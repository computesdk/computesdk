/**
 * @computesdk/luxor — ComputeSDK provider for Luxor (formerly Tenki Cloud) sandboxes.
 *
 * Usage:
 *   import { luxor } from "@computesdk/luxor";
 *   import { compute } from "computesdk";
 *
 *   compute.setConfig({
 *     provider: luxor({ apiKey: "lx_..." }),
 *   });
 *
 *   const sandbox = await compute.sandbox.create();
 *   const result = await sandbox.runCommand("echo hello");
 *   await sandbox.destroy();
 */

import { defineProvider, escapeShellArg, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from "@computesdk/provider";
import { luxorCommandLimit, LUXOR_MAX_INITIAL_LIFETIME_MS, luxorLifetime, luxorSizes, luxorPauseCapabilities } from "./metadata";
import type { LuxorConfig } from "./metadata";

export { luxorMetadata } from "./metadata";
export type { LuxorConfig } from "./metadata";
import type { RunCommandOptions, CommandResult, InstanceInfo, CreateInstanceOptions, CreateTemplateOptions, FileEntry, ProcessRuntimeOptions, ProviderTemplateManager } from "computesdk";
import {
  LuxorSandbox,
  TemplateSpec,
  type Template,
  type TemplateBuild,
  Session,
  type SessionState,
  type CreateOptions,
  type Output,
  SessionNotFoundError,
  stdoutText,
  stderrText,
} from "@luxorai/sandbox";



// ---------------------------------------------------------------------------
// Client resolution
// ---------------------------------------------------------------------------

/**
 * One LuxorSandbox client per (token, baseUrl) pair. The client owns a gRPC
 * transport, so we memoize rather than reconnecting on every collection-level
 * call (create/getById/list/destroy).
 */

/** One session.extend() adds at most 24h (@luxorai/sandbox README). */
const MAX_EXTEND_PER_CALL_MS = 24 * 3_600_000;

const clients = new Map<string, LuxorSandbox>();

function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function resolveApiKey(config: LuxorConfig): string {
  const apiKey = config.apiKey ?? firstEnv('LUXOR_API_KEY', 'LUXOR_AUTH_TOKEN', 'LUXORAI_API_KEY', 'LUXORAI_AUTH_TOKEN', 'TENKI_API_KEY', 'TENKI_AUTH_TOKEN');
  if (!apiKey) {
    throw new Error(
      "Missing API key for Luxor.\n\n" +
        "Create one at https://luxor.ai (workspace settings > API Keys)\n" +
        'Then pass it: luxor({ apiKey: "lx_..." })\n' +
        "Or set LUXOR_API_KEY (or LUXOR_AUTH_TOKEN) in your environment.",
    );
  }
  return apiKey;
}

function resolveBaseUrl(config: LuxorConfig): string | undefined {
  return config.baseUrl ?? firstEnv('LUXOR_API_ENDPOINT', 'LUXOR_API_URL', 'LUXORAI_API_ENDPOINT', 'LUXORAI_API_URL', 'TENKI_API_ENDPOINT', 'TENKI_API_URL');
}

function resolveWorkspaceId(config: LuxorConfig): string | undefined {
  return config.workspaceId ?? firstEnv('LUXOR_WORKSPACE_ID', 'LUXORAI_WORKSPACE_ID', 'TENKI_WORKSPACE_ID');
}

function clientKey(config: LuxorConfig): string {
  return `${resolveApiKey(config)}::${resolveBaseUrl(config) ?? ''}`;
}

function newClient(config: LuxorConfig): LuxorSandbox {
  return new LuxorSandbox({
    authToken: resolveApiKey(config),
    baseUrl: resolveBaseUrl(config),
  });
}

function getClient(config: LuxorConfig): LuxorSandbox {
  const key = clientKey(config);
  let client = clients.get(key);
  if (!client) {
    client = newClient(config);
    clients.set(key, client);
  }
  return client;
}

// ---------------------------------------------------------------------------
// Session bookkeeping
// ---------------------------------------------------------------------------

/**
 * created_at is on the wire but not yet surfaced by the TS SDK Session, so we
 * record observation time as a best-effort createdAt for getInfo(). Instance
 * methods only receive the sandbox, so exec-time defaults (timeout) are
 * stashed per session as well.
 */
const observedAt = new WeakMap<Session, Date>();
const sessionConfig = new WeakMap<Session, LuxorConfig>();

function rememberSession(session: Session, config: LuxorConfig): Session {
  if (!observedAt.has(session)) observedAt.set(session, new Date());
  sessionConfig.set(session, config);
  return session;
}

/**
 * Sessions this process created or fetched by id, keyed by credentials and id.
 * sandbox.destroy() passes only the id, so destroy closes the held Session in
 * one TerminateSession round trip instead of a GetSession first, which also
 * releases that Session's data-plane connection and credential renewal. Held
 * weakly so sandboxes that are never destroyed here can still be collected.
 */
const heldSessions = new Map<string, WeakRef<Session>>();
const heldSessionCleanup = new FinalizationRegistry<string>((key) => {
  if (!heldSessions.get(key)?.deref()) heldSessions.delete(key);
});

function heldSessionKey(config: LuxorConfig, sandboxId: string): string {
  return `${clientKey(config)}::${sandboxId}`;
}

function holdSession(session: Session, config: LuxorConfig): Session {
  const key = heldSessionKey(config, session.id);
  heldSessions.set(key, new WeakRef(session));
  heldSessionCleanup.register(session, key);
  return rememberSession(session, config);
}

/** The configured guest account, or undefined to act as the default user. */
function resolveUser(config: LuxorConfig): string | undefined {
  if (config.user === undefined || config.user === null) return undefined;
  if (typeof config.user !== "string") {
    throw new TypeError(`Luxor provider option "user" must be a string, got ${typeof config.user}`);
  }
  return config.user.trim() || undefined;
}

/**
 * A command that could not start as the configured user (for example an
 * account that cannot enter the sandbox workdir) ends with a negative exit
 * code and no output. Say why instead of returning a bare failure.
 */
function startFailureHint(user: string | undefined, exitCode: number, stderr: string): string {
  if (!user || exitCode >= 0 || stderr) return stderr;
  return (
    `Luxor could not start the command as user "${user}" (exit ${exitCode}). ` +
    "The account must be able to enter the working directory: cwd if given, else the sandbox workdir (/home/tenki)."
  );
}

/** `{ user }` when a guest account is configured; empty otherwise, so calls stay unchanged. */
function userOptions(session: Session): { user?: string } {
  const user = resolveUser(sessionConfig.get(session) ?? {});
  return user ? { user } : {};
}

function mapStatus(state: SessionState): InstanceInfo["status"] {
  switch (state) {
    case "RUNNING":
    case "CREATING":
    case "RESUMING":
      return "running";
    case "PAUSED":
    case "PAUSING":
    case "USER_SHUTDOWN":
    case "TERMINATING":
    case "TERMINATED":
      return "stopped";
    default:
      return "error";
  }
}

function toCreateOptions(config: LuxorConfig, options?: CreateInstanceOptions): CreateOptions {
  const opts: CreateOptions = {};
  const workspaceId = resolveWorkspaceId(config);
  if (workspaceId) opts.workspaceId = workspaceId;
  if (options?.name) opts.name = options.name;
  if (options?.envs) opts.env = options.envs;
  if (options?.metadata) {
    // Luxor metadata values are strings.
    opts.metadata = Object.fromEntries(Object.entries(options.metadata).map(([k, v]) => [k, String(v)]));
  }
  if (options?.templateId) opts.image = options.templateId;
  if (options?.snapshotId) opts.snapshotId = options.snapshotId;
  if (options?.timeout) opts.maxDurationMs = Math.min(options.timeout, LUXOR_MAX_INITIAL_LIFETIME_MS);

  // Resources: per-call override (via CreateInstanceOptions' index signature)
  // wins over provider-level defaults.
  const cpuCores = (options as Record<string, unknown> | undefined)?.cpuCores ?? config.cpuCores;
  const memoryMb = (options as Record<string, unknown> | undefined)?.memoryMb ?? config.memoryMb;
  const diskSizeGb = (options as Record<string, unknown> | undefined)?.diskSizeGb ?? config.diskSizeGb;
  if (typeof cpuCores === "number") opts.cpuCores = cpuCores;
  if (typeof memoryMb === "number") opts.memoryMb = memoryMb;
  if (typeof diskSizeGb === "number") opts.diskSizeGb = diskSizeGb;

  if (isUnifiedVolumeMounts(options?.volumes)) {
    opts.volumes = options!.volumes!.map((m) => {
      const ref = resolveVolumeRef(m.volume);
      return { volumeId: ref.id ?? ref.name!, mountPath: m.mountPath, readOnly: m.readOnly };
    });
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

/**
 * Treat "no such sandbox" uniformly: the API raises SessionNotFoundError for
 * unknown UUIDs, but rejects non-UUID ids with a validation error before the
 * lookup. Either way the id names no session.
 */
function isMissingSession(err: unknown): boolean {
  if (err instanceof SessionNotFoundError) return true;
  return err instanceof Error && err.message.includes("session_id: value must be a valid UUID");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a command line through a shell. ComputeSDK passes runCommand a full
 * shell command string, whereas Luxor's Session.exec executes argv directly
 * (execve, no shell), so we wrap with `sh -lc`.
 */
async function runShell(session: Session, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const config = sessionConfig.get(session) ?? {};
  const asUser = userOptions(session);
  // As a configured user, also start exec in cwd: exec otherwise starts in the
  // workdir, which that account may not be able to enter.
  const execOptions = asUser.user && options?.cwd ? { ...asUser, cwd: options.cwd } : asUser;
  const line = options?.cwd ? `cd ${shellQuote(options.cwd)} && ${command}` : command;

  if (options?.background) {
    // Detach stdio so the background process does not hold the exec output
    // stream open (a bare `&` would keep exec waiting forever).
    const detached = `{ ${line} ; } >/dev/null 2>&1 </dev/null &`;
    const started = await session.exec("sh", { args: ["-lc", detached], env: options?.env, ...execOptions });
    if (asUser.user && started.exitCode !== 0) {
      // The detaching shell itself failed, so nothing runs in the background.
      return {
        stdout: "",
        stderr: startFailureHint(asUser.user, started.exitCode, stderrText(started)),
        exitCode: started.exitCode,
        durationMs: started.durationMs,
      };
    }
    return { stdout: "", stderr: "", exitCode: 0, durationMs: 0 };
  }

  // Persistent streaming decoders so multi-byte UTF-8 sequences split across
  // chunks are reassembled instead of corrupted.
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();
  const onOutput =
    options?.onStdout || options?.onStderr
      ? (out: Output) => {
          if (out.isStderr) {
            const text = stderrDecoder.decode(out.data, { stream: true });
            if (text) options?.onStderr?.(text);
          } else {
            const text = stdoutDecoder.decode(out.data, { stream: true });
            if (text) options?.onStdout?.(text);
          }
        }
      : undefined;

  const result = await session.exec("sh", {
    args: ["-lc", line],
    timeoutMs: options?.timeout ?? config.timeout,
    env: options?.env,
    onOutput,
    ...execOptions,
  });

  if (onOutput) {
    // Flush any buffered partial UTF-8 sequence left at stream end.
    const stdoutTail = stdoutDecoder.decode();
    if (stdoutTail) options?.onStdout?.(stdoutTail);
    const stderrTail = stderrDecoder.decode();
    if (stderrTail) options?.onStderr?.(stderrTail);
  }

  const timedOut = result.status === "TIMED_OUT";
  const stderr = startFailureHint(asUser.user, result.exitCode, stderrText(result));
  return {
    stdout: stdoutText(result),
    stderr: timedOut ? [stderr, "Luxor command timed out."].filter(Boolean).join("\n") : stderr,
    exitCode: timedOut ? 124 : result.exitCode,
    durationMs: result.durationMs,
  };
}

/**
 * Without a configured user, Luxor's data-plane filesystem API is scoped to
 * the sandbox workdir (/home/tenki) and rejects other paths, though the guest
 * can reach them. With one, file calls reach any path that account can.
 */
function isOutsideWorkdir(err: unknown): boolean {
  return err instanceof Error && err.message.includes("path outside workdir");
}

async function shellOrThrow(session: Session, command: string): Promise<string> {
  const result = await runShell(session, command);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `Command failed with exit code ${result.exitCode}: ${command}`);
  }
  return result.stdout;
}

// Base64 chunk per exec, well under the kernel's per-argument limit.
const SHELL_WRITE_CHUNK = 96 * 1024;

async function shellWriteFile(session: Session, path: string, content: string): Promise<void> {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  const q = shellQuote(path);
  await shellOrThrow(session, `mkdir -p "$(dirname ${q})" && : > ${q}`);
  for (let i = 0; i < b64.length; i += SHELL_WRITE_CHUNK) {
    await shellOrThrow(session, `printf '%s' '${b64.slice(i, i + SHELL_WRITE_CHUNK)}' | base64 -d >> ${q}`);
  }
}

async function shellReadFile(session: Session, path: string): Promise<string> {
  const out = await shellOrThrow(session, `base64 < ${shellQuote(path)}`);
  return Buffer.from(out.replace(/\s+/g, ""), "base64").toString("utf8");
}

async function shellReaddir(session: Session, path: string): Promise<FileEntry[]> {
  const list = `find ${shellQuote(path)} -mindepth 1 -maxdepth 1`;
  // BusyBox find (Alpine) has no -printf; its stat prints the same fields, with whole-second times.
  const out = await shellOrThrow(
    session,
    `if find / -maxdepth 0 -printf '' 2>/dev/null; then ${list} -printf '%y\\t%s\\t%T@\\t%f\\n'; ` +
      `else ${list} -exec stat -c '%F\t%s\t%Y\t%n' {} +; fi`,
  );
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [kind, size, mtime, ...name] = line.split("\t");
      return {
        name: basename(name.join("\t")),
        type: kind === "d" || kind === "directory" ? ("directory" as const) : ("file" as const),
        size: Number(size),
        modified: new Date(Number(mtime) * 1000),
      };
    });
}

async function nativeOrShell<T>(native: () => Promise<T>, shell: () => Promise<T>): Promise<T> {
  try {
    return await native();
  } catch (err) {
    if (isOutsideWorkdir(err)) return shell();
    throw err;
  }
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}



/** Adds `ms` to the session's deadline, in steps of at most 24 h; `extend(additionalMs)` adds to it. */
async function addToSession(session: Session, ms: number): Promise<void> {
  let remaining = Math.ceil(ms);
  while (remaining > 0) {
    const step = Math.min(remaining, MAX_EXTEND_PER_CALL_MS);
    await session.extend(step);
    remaining -= step;
  }
}

/**
 * `extendLifetime`: the deadline moves `ms` later. Session.extend(additionalMs) adds time to the current
 * deadline ("Time added by one `extend` call | Up to 24 hours", https://luxor.ai/docs/sandbox/sessions#session-lifetime;
 * @luxorai/sandbox dist/esm/session.d.ts). A sticky session has no deadline and is left as it is.
 */
async function extendSession(session: Session, ms: number): Promise<void> {
  if (await sessionDeadline(session) === null) return;
  await addToSession(session, ms);
}

/**
 * The session's deadline, `timeoutAt` (@luxorai/sandbox dist/esm/session.d.ts), read fresh, as epoch ms.
 * A sticky session has none: null. A non-sticky one without a readable `timeoutAt` is an error.
 */
async function sessionDeadline(session: Session): Promise<number | null> {
  await session.refresh();
  if (session.sticky) return null;
  const at = session.timeoutAt instanceof Date ? session.timeoutAt.getTime() : NaN;
  if (!Number.isFinite(at) || at <= 0) throw new Error(`Luxor did not report when session ${session.id} times out (timeoutAt).`);
  return at;
}

async function getSessionExpiresAt(session: Session): Promise<Date | null> {
  const at = await sessionDeadline(session);
  return at === null ? null : new Date(at);
}

/** At create: extends until the deadline is at least now + `ms`. */
async function extendSessionFromNow(session: Session, ms: number): Promise<void> {
  await session.refresh();
  if (session.sticky) return;
  const deadline = session.timeoutAt.getTime();
  const remaining = Math.ceil(deadline > 0 ? Date.now() + ms - deadline : ms);
  if (remaining > 0) await addToSession(session, remaining);
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface LuxorCreateTemplateOptions extends CreateTemplateOptions {
  /** OCI image to import. */
  image: string;
  /** Replace the recipe of a same-named workspace template and rebuild it. */
  replaceExisting?: boolean;
}

export interface LuxorTemplate {
  id: string;
  provider: string;
  name: string;
  createdAt: Date;
  /** Image the template builds; instances.create({ templateId }) takes this or `id`. */
  imageRef?: string;
  containerImageDigest?: string;
}

function toTemplate(providerId: string, template: Template, build = template.latestBuild): LuxorTemplate {
  return {
    id: template.id,
    provider: providerId,
    name: template.name,
    createdAt: template.createdAt,
    imageRef: build?.image?.ref,
    containerImageDigest: build?.provenance?.containerImageDigest,
  };
}

const TEMPLATE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Luxor boots image refs, not template ids. A bare template name is its ref in the caller's workspace. */
async function templateImageRef(client: LuxorSandbox, templateId: string): Promise<string> {
  const template = await client.getTemplate(templateId);
  return template.latestBuild?.image?.ref || template.name;
}

// Template operations return plain data, so their transport can close as soon as the RPCs finish.
async function withTemplateClient<T>(config: LuxorConfig, run: (client: LuxorSandbox) => Promise<T>): Promise<T> {
  const client = newClient(config);
  try {
    return await run(client);
  } finally {
    client.close();
  }
}

const defineLuxorProvider = (providerId: string) => defineProvider<Session, LuxorConfig, LuxorTemplate>({
  name: providerId,
  sizes: luxorSizes,
  methods: {
    instances: {
      create: async (config, options) => {
        const client = getClient(config);
        const createOptions = toCreateOptions(config, options);
        if (options?.templateId && TEMPLATE_ID.test(options.templateId)) {
          createOptions.image = await templateImageRef(client, options.templateId);
        }
        const session = await client.createAndWait(createOptions);
        if (options?.timeout !== undefined && options.timeout > LUXOR_MAX_INITIAL_LIFETIME_MS) {
          try {
            await extendSessionFromNow(session, options.timeout);
          } catch (error) {
            try {
              await session.close();
            } catch (cleanupError) {
              if (!isMissingSession(cleanupError)) {
                throw Object.assign(new Error(`Failed to extend and clean up Luxor session ${session.id}`), { cause: error, cleanupError });
              }
            }
            throw error;
          }
        }
        return { instance: holdSession(session, config), instanceId: session.id };
      },

      getById: async (config, sandboxId) => {
        const client = getClient(config);
        try {
          const session = await client.get(sandboxId);
          return { instance: holdSession(session, config), instanceId: session.id };
        } catch (err) {
          if (isMissingSession(err)) return null;
          throw err;
        }
      },

      list: async (config) => {
        const client = getClient(config);
        const sessions = await client.list();
        return sessions.map((session) => ({ instance: rememberSession(session, config), instanceId: session.id,
        }));
      },

      destroy: async (config, sandboxId) => {
        const key = heldSessionKey(config, sandboxId);
        const held = heldSessions.get(key)?.deref();
        try {
          await (held ?? (await getClient(config).get(sandboxId))).close();
        } catch (err) {
          if (!isMissingSession(err)) throw err; // a held Session stays for a retry
        }
        // Closed or already gone; keep an entry a concurrent getById replaced.
        if (heldSessions.get(key)?.deref() === held) heldSessions.delete(key);
      },

      runCommand: (sandbox, command, options) => runShell(sandbox, command, options),

      getInfo: async (sandbox) => {
        const remaining = sandbox.timeoutAt.getTime() - Date.now();
        return {
          id: sandbox.id,
          provider: providerId,
          status: mapStatus(sandbox.state),
          createdAt: observedAt.get(sandbox) ?? new Date(),
          timeout: remaining > 0 ? remaining : 0,
          metadata: {
            name: sandbox.name,
            state: sandbox.state,
            cpuCores: sandbox.cpuCores,
            memoryMb: sandbox.memoryMb,
            diskSizeGb: sandbox.diskSizeGb,
            workspaceId: sandbox.workspaceId,
            tags: sandbox.tags,
          },
        };
      },

      getUrl: async (sandbox, options) => {
        const exposed = await sandbox.exposePort(options.port);
        return exposed.previewUrl;
      },

      getInstance: (sandbox) => sandbox,

      // Pause keeps memory: processes, /tmp and the rest of the guest survive.
      pause: async (sandbox) => {
        await sandbox.pause();
        if (sandbox.state !== "PAUSED") await sandbox.waitPaused();
      },
      resume: async (sandbox) => {
        await sandbox.resume();
        if (sandbox.state !== "RUNNING") await sandbox.waitResumed();
      },
      pauseCapabilities: luxorPauseCapabilities,

      lifetime: luxorLifetime,

      commandLimit: luxorCommandLimit,
      extendLifetime: extendSession,
      getExpiresAt: getSessionExpiresAt,

      attachVolume: async (sandbox, volume, mountPath) => {
        const ref = resolveVolumeRef(volume);
        await (sandbox as Session).attachVolume(ref.id ?? ref.name!, mountPath);
      },
      detachVolume: async (sandbox, volume) => {
        const ref = resolveVolumeRef(volume);
        await (sandbox as Session).detachVolume(ref.id ?? ref.name!);
      },

      // Native filesystem: Luxor exposes real file primitives over its data
      // plane, so we bypass the shell-based fallback (and its escaping
      // hazards). The runCommand parameter is intentionally unused.
      filesystem: {
        // File calls act as the configured user, if any. Without one, paths
        // outside the workdir fall back to the shell.
        readFile: (sandbox, path) =>
          nativeOrShell(
            async () => new TextDecoder().decode(await sandbox.readFile(path, userOptions(sandbox))),
            () => shellReadFile(sandbox, path),
          ),
        writeFile: (sandbox, path, content) =>
          nativeOrShell(
            () => sandbox.writeFile(path, content, userOptions(sandbox)),
            () => shellWriteFile(sandbox, path, content),
          ),
        mkdir: (sandbox, path) =>
          nativeOrShell(
            () => sandbox.mkdir(path, userOptions(sandbox)),
            async () => { await shellOrThrow(sandbox, `mkdir -p ${shellQuote(path)}`); },
          ),
        readdir: (sandbox, path): Promise<FileEntry[]> =>
          nativeOrShell(
            async () => {
              // As a configured user, list dotfiles too, like the shell
              // fallback (`find`) this path replaces outside the workdir.
              const asUser = userOptions(sandbox);
              const entries = await sandbox.list(path, asUser.user ? { ...asUser, includeHidden: true } : {});
              return entries.map((entry) => ({
                name: basename(entry.path),
                type: entry.isDir ? ("directory" as const) : ("file" as const),
                size: Number(entry.size),
                modified: new Date(Number(entry.modifiedUnixNs / 1_000_000n)),
              }));
            },
            () => shellReaddir(sandbox, path),
          ),
        // exists goes through the shell: the data-plane stat can briefly
        // report a just-removed file as present, while `test -e` is always
        // consistent with the guest filesystem.
        exists: async (sandbox, path, runCommand) => {
          const result = await runCommand(sandbox, `test -e "${escapeShellArg(path)}"`);
          return result.exitCode === 0;
        },
        remove: (sandbox, path) =>
          nativeOrShell(
            () => sandbox.remove(path, userOptions(sandbox)),
            async () => { await shellOrThrow(sandbox, `rm -rf ${shellQuote(path)}`); },
          ),
      },
    },

    template: {
      create: async (config, options) => {
        const { image, replaceExisting } = options as LuxorCreateTemplateOptions;
        const name = options.name?.trim();
        if (!name || !image?.trim()) {
          throw new Error("Luxor template.create requires a name and an OCI image");
        }
        if (options.description !== undefined || options.metadata !== undefined) {
          throw new Error("Luxor templates do not support description or metadata");
        }
        const workspaceId = resolveWorkspaceId(config);
        const scope = workspaceId ? { workspaceId } : undefined;
        const spec = new TemplateSpec().fromContainerImage(image.trim());
        return withTemplateClient(config, async (client) => {
          const existing = replaceExisting
            ? (await client.listTemplates(scope)).find((template) => template.name === name)
            : undefined;
          const template = existing
            ? await client.updateTemplate(existing, { spec })
            : await client.createTemplate({ ...scope, name, spec });
          let build: TemplateBuild | undefined;
          try {
            build = await client.buildTemplate(template);
            build = await client.waitForTemplateBuild(build);
            if (build.state !== "READY" || !build.image?.ref) {
              throw new Error(`Luxor template build ${build.id} did not produce a bootable image: ${build.error || build.state}`);
            }
            return toTemplate(providerId, template, build);
          } catch (error) {
            if (!existing) {
              try {
                // Luxor refuses to delete a template while it builds, and to cancel a build that finished.
                if (build) await client.cancelTemplateBuild(build.id).catch(() => {});
                await client.deleteTemplate(template.id);
              } catch (cleanupError) {
                throw Object.assign(
                  new Error(`Failed to build and clean up Luxor template ${template.id}`),
                  { cause: error, cleanupError },
                );
              }
            }
            throw error;
          }
        });
      },
      list: (config, options) => withTemplateClient(config, async (client) => {
        const workspaceId = resolveWorkspaceId(config);
        const templates = await client.listTemplates(workspaceId ? { workspaceId } : undefined);
        return templates.slice(0, options?.limit).map((template) => toTemplate(providerId, template));
      }),
      delete: (config, templateId) => withTemplateClient(config, async (client) => {
        await client.deleteTemplate(templateId);
      }),
    },

    snapshot: {
      // Memory snapshots: the restore resumes running processes and keeps the
      // root filesystem, except /tmp, which Luxor empties on the source while
      // capturing. The source keeps running.
      capabilities: { scope: "rootfs", path: "/home/tenki", memory: true, destroysSource: false },
      create: async (config, sandboxId, options) => {
        const client = getClient(config);
        const snap = await client.createSnapshotAndWait(sandboxId, { name: options?.name });
        return { id: snap.id, provider: providerId, createdAt: snap.createdAt, metadata: options?.metadata, native: snap };
      },
      list: async (config, options) => {
        const client = getClient(config);
        const instanceId = options?.instanceId ?? options?.sandboxId;
        const workspaceId = resolveWorkspaceId(config);
        const snaps = instanceId
          ? await client.listSessionSnapshots(instanceId)
          : await client.listSnapshots(workspaceId ? { workspaceId } : undefined);
        const items = snaps.map((snap) => ({ id: snap.id, provider: providerId, createdAt: snap.createdAt, native: snap }));
        return options?.limit ? items.slice(0, options.limit) : items;
      },
      delete: async (config, snapshotId) => {
        const client = getClient(config);
        await client.deleteSnapshot(snapshotId);
      },
    },

    volume: {
      create: async (config, options) => {
        const client = getClient(config);
        const workspaceId = resolveWorkspaceId(config);
        const v = await client.createVolume({
          name: options.name,
          sizeBytes: options.sizeBytes ?? 10 * 1024 * 1024 * 1024,
          ...(workspaceId ? { workspaceId } : {}),
        });
        // SYNC_PENDING on a fresh volume is the create-time equivalent of the
        // attach race the API already reports; wait before handing it back.
        const ready = await client.waitVolumeReady(v.id);
        return { id: ready.id, name: ready.name, native: ready };
      },
      get: async (config, volumeIdOrName: string) => {
        const client = getClient(config);
        try {
          const v = await client.getVolume(volumeIdOrName);
          return v ? { id: v.id, name: v.name, native: v } : null;
        } catch { return null; }
      },
      list: async (config) => {
        const client = getClient(config);
        const volumes = await client.listVolumes();
        return (volumes ?? []).map((v) => ({ id: v.id, name: v.name, native: v }));
      },
      delete: async (config, volumeIdOrName: string) => {
        const client = getClient(config);
        await withVolumeSettle(() => client.deleteVolume(volumeIdOrName));
      },
    }
  },
});

export type LuxorProvider = Omit<ReturnType<ReturnType<typeof defineLuxorProvider>>, "template"> & {
  readonly template: Omit<ProviderTemplateManager<LuxorTemplate, LuxorCreateTemplateOptions>, "create"> & {
    create(options: LuxorCreateTemplateOptions): Promise<LuxorTemplate & { imageRef: string }>;
  };
};

/** @internal Lets the deprecated `@computesdk/tenki` package keep reporting its original provider id. */
export function createLuxorProvider(providerId: string): (config: LuxorConfig & ProcessRuntimeOptions) => LuxorProvider {
  const provider = defineLuxorProvider(providerId);
  return (config) => provider(config) as LuxorProvider;
}

export const luxor = createLuxorProvider("luxor");

export default luxor;
