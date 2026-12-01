---
{
  "kind": "sandbox",
  "version": 1,
  "website": "https://www.computesdk.com"
}
---

# Add a Flue Sandbox Adapter: ComputeSDK

You are an AI coding agent installing the ComputeSDK sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-created ComputeSDK instance (created with the user's own
`computesdk` client) into Flue's `SandboxFactory` interface. The user owns
the instance lifecycle; this adapter just adapts it.

Created without naming a provider, the instance is placed by the ComputeSDK
router: the user's organization's routing order, failover past a provider
that is down or hanging, and load spread across providers. The agent works
the same on whichever provider it lands on: the adapter uses the instance's
own working directory, reads and writes binary files exactly, runs commands
of any length, and reports a sandbox that dies mid-call as
`SandboxDiedError`.

## Where to write the file

Select the first existing source directory: `<root>/.flue/`, then `<root>/src/`,
then `<root>/`. Write the adapter to `<source-dir>/sandboxes/computesdk.ts`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
`SandboxDriver` contract.

```ts
// flue-blueprint: sandbox/computesdk@1
/**
 * ComputeSDK adapter for Flue.
 *
 * Wraps an already-created ComputeSDK instance into Flue's SandboxFactory
 * interface. Create the instance with the `computesdk` SDK: with no provider
 * named, the ComputeSDK router places it — the org's routing order, failover
 * from a provider that is down or hanging, and load spread across providers.
 *
 * @example
 * ```typescript
 * 'use agent';
 * import { compute } from 'computesdk';
 * import { useModel, useSandbox } from '@flue/runtime';
 * import { computesdk } from './sandboxes/computesdk';
 *
 * export function Assistant() {
 *   useModel('anthropic/claude-sonnet-4-6');
 *   useSandbox({
 *     // Lazy, per the SandboxFactory contract: the instance is created once,
 *     // inside createSandbox(), at initialization — never on a re-render.
 *     async createSandbox(options) {
 *       const instance = await compute.instances.create({ timeout: 30 * 60_000 });
 *       return computesdk(instance).createSandbox(options);
 *     },
 *   });
 *   return 'You are a helpful assistant with a full sandbox.';
 * }
 * ```
 */
import { sandboxFromDriver, SandboxDiedError } from '@flue/runtime';
import type { FileStat, Sandbox, SandboxDriver, SandboxFactory } from '@flue/runtime';
import { ShellProcessUnsupportedError } from 'computesdk';
import type { InstanceInterface, ProcessHandle } from 'computesdk';

/** How often the death detector reads instance state while a call is pending. */
const STATE_POLL_MS = 5_000;
/**
 * How long a state probe may go unanswered before the instance is presumed
 * dead. Longer than a provider SDK's own status read needs: the probe goes
 * through the platform API, which can take over 10 s to answer while it
 * carries a large upload, and a false death kills a healthy agent run. A
 * control plane that is truly gone fails the in-flight call by itself.
 */
const PROBE_SILENCE_MS = 30_000;
/** Probes after an infrastructure-shaped failure, and the spacing between them. */
const CONFIRM_PROBES = 3;
const CONFIRM_SPACING_MS = 1_000;
/**
 * The longest command that runs as one request. The hosted platform holds a
 * command inside one HTTP request (290 s); anything longer, or unbounded, runs
 * as a background process and is waited on across requests instead.
 */
const SINGLE_REQUEST_EXEC_MS = 280_000;
/** Deadline for the adapter's own short housekeeping commands (stat, mkdir, base64 chunks). */
const HOUSEKEEPING_MS = 60_000;
/** Text written in one files request; larger or binary content is sent in base64 chunks. */
const DIRECT_WRITE_BYTES = 3 * 1024 * 1024;
/** Raw bytes per base64 chunk (about 2.7 MB encoded, inside one request either way). */
const CHUNK_BYTES = 2 * 1024 * 1024;
/** Smallest base64 read before a provider's output cap is treated as a failure. */
const MIN_READ_CHUNK = 3 * 1024;
/** Exit code for a command killed at its deadline, as `timeout(1)` reports it. */
const TIMEOUT_EXIT_CODE = 124;

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/** A 404 from the platform: the instance no longer exists. */
function isGone(error: unknown): boolean {
	return (error as { status?: unknown } | null)?.status === 404;
}

/**
 * Await a ComputeSDK call while watching for instance death. A call that is in
 * flight when the instance dies would otherwise wait out its whole request
 * (minutes, or forever for a background-process wait). While the call is
 * pending this polls `instance.getInfo()` and rejects with
 * {@link SandboxDiedError} once the instance is stopped, errored or gone; a
 * probe that goes unanswered for the silence bound means the control plane is
 * unreachable too, and the instance is presumed dead with it.
 *
 * A probe that rejects for any other reason (a 5xx, a network blip) is an
 * answer, not death: polling continues, so a transient control-plane error
 * never kills a healthy command. There is deliberately no deadline here —
 * caller-facing cancellation is owned by `sandboxFromDriver`.
 */
function raceInstanceDeath<T>(
	instance: InstanceInterface,
	operation: string,
	call: Promise<T>,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		let silenceTimer: ReturnType<typeof setTimeout> | undefined;

		const settle = (complete: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(pollTimer);
			clearTimeout(silenceTimer);
			complete();
		};

		const probe = (): void => {
			silenceTimer = setTimeout(() => {
				settle(() => reject(new SandboxDiedError({ operation, reason: 'probe_silent' })));
			}, PROBE_SILENCE_MS);
			instance.getInfo().then(
				(info) => {
					if (settled) return;
					clearTimeout(silenceTimer);
					if (info.status !== 'running') {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						pollTimer = setTimeout(probe, STATE_POLL_MS);
					}
				},
				(error: unknown) => {
					if (settled) return;
					clearTimeout(silenceTimer);
					if (isGone(error)) {
						settle(() => reject(new SandboxDiedError({ operation, reason: 'stopped' })));
					} else {
						pollTimer = setTimeout(probe, STATE_POLL_MS);
					}
				},
			);
		};
		pollTimer = setTimeout(probe, STATE_POLL_MS);

		// These handlers double as the losing branch's rejection consumer, so a
		// late settlement after death can't surface as an unhandled rejection.
		call.then(
			(value) => settle(() => resolve(value)),
			(error: unknown) => {
				if (settled) return;
				// The call may have failed *because* the instance died before the
				// next probe ("not found" from a read, a dropped exec). One probe
				// tells the two apart, so death is reported as death.
				clearTimeout(pollTimer);
				confirmDead(instance, infrastructureError(error) ? CONFIRM_PROBES : 1).then((dead) => {
					settle(() => reject(dead ? new SandboxDiedError({ operation, reason: 'stopped' }) : error));
				});
			},
		);
	});
}

/**
 * A failure that could mean the instance is going away (a 5xx, a dropped
 * connection, a process read with no reply) rather than an ordinary answer
 * about the request (a missing path, a 4xx, a refused argument).
 */
function infrastructureError(error: unknown): boolean {
	const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
	if (code === 'ENOENT' || code === 'invalid_argument') return false;
	return !(typeof status === 'number' && status >= 400 && status < 500);
}

/** One bounded liveness probe: true only when the instance is authoritatively gone. */
function probeDead(instance: InstanceInterface): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const silence = setTimeout(() => resolve(false), PROBE_SILENCE_MS);
		instance.getInfo().then(
			(info) => {
				clearTimeout(silence);
				resolve(info.status !== 'running');
			},
			(error: unknown) => {
				clearTimeout(silence);
				resolve(isGone(error));
			},
		);
	});
}

/**
 * Liveness probes after a failed call. An infrastructure failure gets a few,
 * a second apart: a destroy or expiry can fail the call a moment before the
 * platform records the instance gone. An ordinary error gets one, so a
 * missing-file read is not held up.
 */
async function confirmDead(instance: InstanceInterface, probes: number): Promise<boolean> {
	for (let attempt = 0; attempt < probes; attempt++) {
		if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, CONFIRM_SPACING_MS));
		if (await probeDead(instance)) return true;
	}
	return false;
}

type ExecOptions = {
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
};

type ExecResult = { stdout: string; stderr: string; exitCode: number };

/**
 * Implements SandboxDriver over ComputeSDK's provider-neutral instance
 * interface. Every call goes through the death detector.
 */
class ComputeSdkSandboxDriver implements SandboxDriver {
	constructor(private instance: InstanceInterface) {}

	private guarded<T>(operation: string, call: Promise<T>): Promise<T> {
		return raceInstanceDeath(this.instance, operation, call);
	}

	/** A short housekeeping command, in one request. */
	private async sh(operation: string, command: string): Promise<ExecResult> {
		const result = await this.guarded(
			operation,
			this.instance.runCommand(command, { timeout: HOUSEKEEPING_MS }),
		);
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
	}

	/** A housekeeping command that must succeed. */
	private async shOk(operation: string, command: string): Promise<string> {
		const result = await this.sh(operation, command);
		if (result.exitCode !== 0) {
			throw new Error(`${operation} failed: ${(result.stderr || result.stdout).trim() || `exit ${result.exitCode}`}`);
		}
		return result.stdout;
	}

	async readFile(path: string): Promise<string> {
		try {
			return await this.guarded('readFile', this.instance.filesystem.readFile(path));
		} catch (error) {
			if (error instanceof SandboxDiedError) throw error;
			// The files API can't read some regular files: past one request's size,
			// or on a provider whose directory listing answers a file's path (the
			// platform then reports the file as a directory). Read those through
			// the shell; anything else (a missing path, a real directory) keeps
			// its own error.
			const isFile = await this.stat(path).then((stat) => stat.isFile, () => false);
			if (!isFile) throw error;
			return new TextDecoder().decode(await this.readFileBuffer(path));
		}
	}

	/**
	 * Raw bytes asked for per base64 read. Providers cap one command's output
	 * (Sail at 1 MiB, Buddy near 100 KB) and cut it differently — Buddy keeps
	 * the start, Sail the end — so a short reply is never trusted: it is
	 * dropped, this shrinks to fit what came back, and the range is read
	 * again. Every later read on this instance starts at the smaller size.
	 */
	private readChunk = CHUNK_BYTES;

	async readFileBuffer(path: string): Promise<Uint8Array> {
		const size = Number((await this.shOk('readFile', `stat -L -c %s -- ${shellQuote(path)}`)).trim());
		const out = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			const want = Math.min(this.readChunk, size - offset);
			const encoded = (await this.shOk(
				'readFile',
				`tail -c +${offset + 1} -- ${shellQuote(path)} | head -c ${want} | base64 | tr -d '\n\r '`,
			)).trim();
			const bytes = Buffer.from(encoded, 'base64');
			if (bytes.length !== want) {
				// Capped: shrink to 90% of what fit and read the same range again.
				const fits = Math.floor((encoded.length * 3) / 4);
				if (want <= MIN_READ_CHUNK || fits === 0) {
					throw new Error(`readFile failed: ${want} bytes at offset ${offset} of ${path} came back as ${bytes.length}`);
				}
				this.readChunk = Math.max(MIN_READ_CHUNK, Math.floor((Math.min(fits, want - 1) * 0.9) / 3) * 3);
				continue;
			}
			out.set(bytes, offset);
			offset += want;
		}
		return out;
	}

	async writeFile(path: string, content: string | Uint8Array): Promise<void> {
		if (typeof content === 'string' && Buffer.byteLength(content, 'utf-8') <= DIRECT_WRITE_BYTES) {
			await this.guarded('writeFile', this.instance.filesystem.writeFile(path, content));
			return;
		}
		const bytes = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content);
		// Staged beside the target: a directory the caller can write to, where a
		// shared /tmp may not be writable through a provider's files API (E2B).
		const slash = path.lastIndexOf('/');
		const part = `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.flue-upload-${Math.random().toString(36).slice(2)}`;
		// Assembled in full beside the target before the target is touched, so a
		// failure partway (or a sandbox that dies) leaves the existing file as it
		// was. `cat >` rather than `mv` writes through a symlink and keeps the
		// target's mode, as an in-place write would.
		const staged = `${part}.data`;
		try {
			await this.shOk('writeFile', `: > ${shellQuote(staged)}`);
			for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
				const chunk = bytes.subarray(offset, offset + CHUNK_BYTES).toString('base64');
				await this.guarded('writeFile', this.instance.filesystem.writeFile(part, chunk));
				await this.shOk('writeFile', `base64 -d ${shellQuote(part)} >> ${shellQuote(staged)}`);
			}
			await this.shOk('writeFile', `cat ${shellQuote(staged)} > ${shellQuote(path)}`);
		} finally {
			await this.sh('writeFile', `rm -f -- ${shellQuote(part)} ${shellQuote(staged)}`).catch(() => undefined);
		}
	}

	async stat(path: string): Promise<FileStat> {
		// No -L: a symlink reports as itself, not its target.
		const line = (await this.shOk('stat', `stat -c '%F|%s|%Y' -- ${shellQuote(path)}`)).trim();
		const [type = '', size = '0', mtime = '0'] = line.split('|');
		return {
			isFile: type.startsWith('regular'),
			isDirectory: type === 'directory',
			isSymbolicLink: type === 'symbolic link',
			size: Number(size),
			mtime: new Date(Number(mtime) * 1000),
		};
	}

	async readdir(path: string): Promise<string[]> {
		try {
			const entries = await this.guarded('readdir', this.instance.filesystem.readdir(path));
			return entries.map((entry) => entry.name).filter((name): name is string => !!name);
		} catch (error) {
			if (error instanceof SandboxDiedError) throw error;
			// Some providers' listings mishandle unusual names; list a real
			// directory through the shell. Anything else keeps its own error.
			const isDirectory = await this.stat(path).then((stat) => stat.isDirectory, () => false);
			if (!isDirectory) throw error;
			const listing = await this.shOk('readdir', `ls -A1 -- ${shellQuote(path)}`);
			return listing.split('\n').filter((name) => name.length > 0);
		}
	}

	async exists(path: string): Promise<boolean> {
		// Sandbox death propagates: it is an infrastructure failure, not a missing path.
		const result = await this.sh('exists', `test -e ${shellQuote(path)} || test -L ${shellQuote(path)}`);
		return result.exitCode === 0;
	}

	async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
		await this.shOk('mkdir', `mkdir ${options?.recursive ? '-p ' : ''}-- ${shellQuote(path)}`);
	}

	async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
		const flags = `${options?.recursive ? 'r' : ''}${options?.force ? 'f' : ''}`;
		await this.shOk('rm', `rm ${flags ? `-${flags} ` : ''}-- ${shellQuote(path)}`);
	}

	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		const { cwd, env, timeoutMs } = options ?? {};
		if (timeoutMs !== undefined && timeoutMs <= SINGLE_REQUEST_EXEC_MS) {
			const result = await this.guarded(
				'exec',
				this.instance.runCommand(command, { cwd, env, timeout: timeoutMs }),
			);
			return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
		}
		return this.guarded('exec', this.execDetached(command, options ?? {}));
	}

	/**
	 * Runs a command as a background process and waits across as many requests
	 * as it takes, so no request-length cap applies. A caller deadline kills the
	 * process and reports exit 124; an abort kills it too (`sandboxFromDriver`
	 * has already released the caller).
	 */
	private async execDetached(command: string, options: ExecOptions): Promise<ExecResult> {
		const { cwd, env, timeoutMs, signal } = options;
		let handle: ProcessHandle;
		try {
			handle = await this.instance.startProcess(command, { cwd, env });
		} catch (error) {
			// An instance that keeps no shell state between commands can't run the
			// process tier; one request, with that provider's own limit, is all there is.
			if (!(error instanceof ShellProcessUnsupportedError)) throw error;
			// The caller's deadline still holds; the provider's own request cap may be lower.
			const result = await this.instance.runCommand(command, { cwd, env, timeout: timeoutMs });
			return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
		}

		const kill = (): void => {
			handle.kill().catch(() => undefined);
		};
		signal?.addEventListener('abort', kill, { once: true });
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			const exited = handle.wait();
			const outcome = timeoutMs === undefined
				? await exited
				: await Promise.race([
					exited,
					new Promise<null>((resolve) => {
						deadline = setTimeout(() => resolve(null), timeoutMs);
					}),
				]);
			if (outcome !== null) {
				return { stdout: outcome.stdout, stderr: outcome.stderr, exitCode: outcome.exitCode };
			}
			exited.catch(() => undefined);
			await handle.kill();
			const final = await handle.status();
			return {
				stdout: final.stdout,
				stderr: `${final.stderr}${final.stderr && !final.stderr.endsWith('\n') ? '\n' : ''}Command timed out after ${timeoutMs} ms\n`,
				exitCode: TIMEOUT_EXIT_CODE,
			};
		} finally {
			clearTimeout(deadline);
			signal?.removeEventListener('abort', kill);
		}
	}
}

/**
 * Create a Flue sandbox factory from a ComputeSDK instance. The user owns the
 * instance lifecycle (destroy it, or let its `timeout` lapse); Flue wraps it
 * into a Sandbox for agent use. The working directory is the instance's own
 * default, which differs by provider — never assume a path like `/home/daytona`.
 */
export function computesdk(instance: InstanceInterface): SandboxFactory {
	return {
		async createSandbox(): Promise<Sandbox> {
			const driver = new ComputeSdkSandboxDriver(instance);
			const pwd = await raceInstanceDeath(
				instance,
				'getWorkDir',
				instance.runCommand('pwd', { timeout: HOUSEKEEPING_MS }),
			);
			const cwd = pwd.exitCode === 0 && pwd.stdout.trim().startsWith('/') ? pwd.stdout.trim() : '/';
			return sandboxFromDriver(driver, cwd);
		},
	};
}
```

## Required dependencies

This adapter imports from `computesdk`, so the user's project needs to
depend on it directly. If their `package.json` does not already list it,
add it:

```bash
npm install computesdk@^4.1.27
```

(Use the user's package manager — `pnpm add`, `yarn add`, etc. if their
lockfile indicates a different one.)

## Authentication

This adapter needs `COMPUTE_API_KEY` (a ComputeSDK organization API key) at
runtime. **Never invent a value for it** — it must come from the user. For
local development, a `compute login` session works in its place.

Use your judgment for where it should live. The project's conventions, an
`AGENTS.md`, or an existing setup (`.env`, `.dev.vars`, a secret manager,
CI vars, etc.) will usually tell you the right answer. If nothing in the
project gives you a clear signal, ask the user instead of guessing.

For reference: `flue run` loads the project's `.env` by default, and
`--env <file>` selects one alternate `.env`-format file. `vite dev` and the
built server read the shell environment (`process.env`).

## Wiring it into an agent

Here's what using this adapter looks like inside a Flue agent. If the
user is already working on an agent that this adapter is meant to plug
into, you can finish that work by wiring the adapter into it. Otherwise,
share this snippet so they can wire it up themselves.

```ts
'use agent';
import { compute } from 'computesdk';
import { useModel, useSandbox } from '@flue/runtime';
import { computesdk } from '../sandboxes/computesdk'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox({
		// Lazy, per the SandboxFactory contract: constructing this object is
		// cheap; the instance is created once, inside createSandbox(), at
		// initialization — never on a re-render. `timeout` bounds how long it
		// lives (and bills) if nothing destroys it.
		async createSandbox(options) {
			const instance = await compute.instances.create({ timeout: 30 * 60_000 });
			return computesdk(instance).createSandbox(options);
		},
	});
	return 'You are a helpful assistant with a full sandbox.';
}
```

Leave the provider unset to get the router's placement and failover. To
pin a provider anyway, pass `providerOrder: ['e2b']` (or several, tried in
order) to `compute.instances.create`.

The `'use agent'` directive at the top is what registers the module with
the application. Mount `createAgentRouter(...)` (from `@flue/runtime/routing`) in
`app.ts` only if the agent needs
an HTTP endpoint — `flue run` and `dispatch()` work without a mount.

## Verify

1. Run the user's typechecker (`npx tsc --noEmit` is a safe default) and
   confirm the new file has no errors.
2. Confirm the import path you used for the adapter matches where you
   actually wrote the file.
3. Tell the user the next steps: install `computesdk` (if you didn't),
   make sure `COMPUTE_API_KEY` is available at runtime (per the
   Authentication section above), and run
   `flue run <path-to-the-agent-module> --message "..."` (or `vite dev`
   for the full application) to try it.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-12-01

Initial version.
