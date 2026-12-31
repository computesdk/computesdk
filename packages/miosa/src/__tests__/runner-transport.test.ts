import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock intercepts the `@miosa/sdk` specifier before module resolution so
// these tests run without the package's real transport. The spies live in
// vi.hoisted() because vi.mock's factory is hoisted above every import in
// this file, including the one below.
type FallbackCreate = (
  params: Record<string, unknown>,
) => Promise<{ id: string; runnerUrl: string; data: Record<string, unknown> }>;

import type { RunnerTransport } from "@miosa/sdk";

type ScriptedTransport = RunnerTransport;

const runnerSpies = vi.hoisted(() => ({
  createSandbox: vi.fn(),
  exec: vi.fn(),
  execStream: vi.fn(),
  destroySandbox: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  checkpoint: vi.fn(),
  fork: vi.fn(),
  deleteCheckpoint: vi.fn(),
  correctedTagFor: vi.fn().mockReturnValue(undefined),
  fsExists: vi.fn(),
  // The sandbox is already launched in every test that doesn't script a
  // launch wait, so the readiness poll answers `ready` by default.
  get: vi.fn().mockResolvedValue({ state: "ready" }),
  close: vi.fn().mockResolvedValue(undefined),
  transport: undefined as ScriptedTransport | undefined,
  constructed: [] as Array<{
    apiKey: string;
    baseDomain?: string;
    fallbackCreate?: FallbackCreate;
  }>,
}));

// When `runnerSpies.transport` is set, the mock hands back the SDK's real
// RunnerClient wired to that in-memory transport instead of the spies, so
// the regional endpoint's own create logic (fallback on an unsupported
// shape, retrying the next address on a refusal) runs for real against
// scripted responses.
vi.mock("@miosa/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@miosa/sdk")>();
  return {
    RunnerClient: vi
      .fn()
      .mockImplementation(
        (options: {
          apiKey: string;
          baseDomain?: string;
          fallbackCreate?: FallbackCreate;
        }) => {
          runnerSpies.constructed.push(options);
          if (runnerSpies.transport) {
            return new actual.RunnerClient({
              ...options,
              transport: runnerSpies.transport,
            });
          }
          return {
            createSandbox: runnerSpies.createSandbox,
            exec: runnerSpies.exec,
            execStream: runnerSpies.execStream,
            destroySandbox: runnerSpies.destroySandbox,
            pause: runnerSpies.pause,
            resume: runnerSpies.resume,
            checkpoint: runnerSpies.checkpoint,
            fork: runnerSpies.fork,
            deleteCheckpoint: runnerSpies.deleteCheckpoint,
            correctedTagFor: runnerSpies.correctedTagFor,
            filesystem: {
              exists: runnerSpies.fsExists,
            },
            get: runnerSpies.get,
            close: runnerSpies.close,
          };
        },
      ),
    // Real error classes, so a test can raise exactly what the SDK raises.
    RunnerConnectError: actual.RunnerConnectError,
    RunnerTimeoutError: actual.RunnerTimeoutError,
    RunnerError: actual.RunnerError,
  };
});

import { RunnerConnectError, RunnerTimeoutError } from "@miosa/sdk";
import {
  closeMiosaRunnerConnections,
  encodeRunnerSnapshotId,
  miosa,
  parseRunnerSnapshotId,
  DEFAULT_BASE_URL,
} from "../index";
import type { MiosaSandboxHandle, MiosaSandboxRecord } from "../index";

// The regional endpoint is the default transport, so every test that does
// not opt out reaches for the RunnerClient. Opting out is explicit:
// `runnerMode: false` or MIOSA_RUNNER_MODE=0.
const API_KEY = "msk_test_0123456789abcdef";

function sandboxRecord(
  overrides: Partial<MiosaSandboxRecord> = {}
): MiosaSandboxRecord {
  return {
    id: "a1b2c3d4-0000-0000-0000-000000000001",
    slug: "a1b2c3d4",
    name: "test-sandbox",
    state: "running",
    template_id: "miosa-sandbox",
    cpu_count: 2,
    memory_mb: 4096,
    timeout_sec: 300,
    metadata: { slug: "a1b2c3d4" },
    preview_url: "https://a1b2c3d4.miosa.ai",
    preview_domain: "miosa.ai",
    created_at: "2026-07-11T00:00:00Z",
    ...overrides,
  };
}

type FetchMock = ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The SSE text /exec/stream sends for a buffered-exec-shaped reply. */
function execSse(scripted: { status: number; body?: unknown }): string {
  const body = (scripted.body ?? {}) as {
    stdout?: string;
    stderr?: string;
    exit_code?: number;
  };
  const events = [
    ...(body.stdout ? [{ type: "stdout", line: body.stdout }] : []),
    ...(body.stderr ? [{ type: "stderr", line: body.stderr }] : []),
    { type: "exit", exit_code: body.exit_code ?? 0 },
  ];
  return events.map((event) => `data: ${JSON.stringify(event)}\n`).join("");
}

async function* singleChunk(text: string): AsyncIterableIterator<string> {
  yield text;
}

describe("regional sandbox endpoint", () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    runnerSpies.createSandbox.mockReset();
    runnerSpies.exec.mockReset();
    runnerSpies.execStream.mockReset();
    runnerSpies.destroySandbox.mockReset();
    runnerSpies.pause.mockReset();
    runnerSpies.resume.mockReset();
    runnerSpies.checkpoint.mockReset();
    runnerSpies.fork.mockReset();
    runnerSpies.deleteCheckpoint.mockReset();
    runnerSpies.correctedTagFor.mockReset().mockReturnValue(undefined);
    runnerSpies.fsExists.mockReset();
    runnerSpies.get.mockReset().mockResolvedValue({ state: "ready" });
    runnerSpies.constructed.length = 0;
    runnerSpies.transport = undefined;
    delete process.env.MIOSA_RUNNER_MODE;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.MIOSA_RUNNER_MODE;
    await closeMiosaRunnerConnections();
  });

  describe("eligibility", () => {
    it("should route through the regional endpoint by default", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(runnerSpies.constructed[0]?.apiKey).toBe(API_KEY);
    });

    it("should opt out with runnerMode: false", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await provider.sandbox.create();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
    });

    it("should opt out with MIOSA_RUNNER_MODE=0", async () => {
      process.env.MIOSA_RUNNER_MODE = "0";
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
    });

    it("should keep the default when MIOSA_RUNNER_MODE is set but unrecognised", async () => {
      process.env.MIOSA_RUNNER_MODE = "";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should route through the runner when runnerMode: true", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(runnerSpies.constructed[0]?.apiKey).toBe(API_KEY);
    });

    it("should route through the runner when MIOSA_RUNNER_MODE=1", async () => {
      process.env.MIOSA_RUNNER_MODE = "1";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should let an explicit runnerMode: false override MIOSA_RUNNER_MODE=1", async () => {
      process.env.MIOSA_RUNNER_MODE = "1";
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await provider.sandbox.create();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
    });

    it("should pass runnerBaseDomain through to the RunnerClient", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({
        apiKey: API_KEY,
        runnerMode: true,
        runnerBaseDomain: "run.staging.internal",
      });

      await provider.sandbox.create();

      expect(runnerSpies.constructed[0]?.baseDomain).toBe(
        "run.staging.internal"
      );
    });
  });

  describe("a custom control plane", () => {
    const CUSTOM_BASE = "https://api.example.test/api/v1";

    function customControlPlane(): void {
      fetchMock.mockImplementation(
        async (url: string, init?: { method?: string }) => {
          const method = init?.method ?? "GET";
          if (url.endsWith("/exec")) {
            return jsonResponse({
              data: { stdout: "from-custom\n", stderr: "", exit_code: 0 },
            });
          }
          if (method === "DELETE") return jsonResponse({ data: {} });
          return jsonResponse(sandboxRecord(), method === "POST" ? 201 : 200);
        },
      );
    }

    const urls = (): string[] =>
      fetchMock.mock.calls.map(([url]) => String(url));

    function expectNothingRegional(): void {
      expect(runnerSpies.constructed).toEqual([]);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
    }

    it("should create, exec and destroy on the configured control plane and never build a regional client", async () => {
      customControlPlane();
      const provider = miosa({ apiKey: API_KEY, baseUrl: CUSTOM_BASE });

      const sandbox = await provider.sandbox.create();
      const result = await sandbox.runCommand("node -v");
      await sandbox.destroy();

      expect(result.stdout).toBe("from-custom\n");
      expect(urls().every((url) => url.startsWith(CUSTOM_BASE))).toBe(true);
      expect(urls()).toHaveLength(3);
      expectNothingRegional();
    });

    it("should look an id up on the configured control plane only", async () => {
      customControlPlane();
      const provider = miosa({ apiKey: API_KEY, baseUrl: CUSTOM_BASE });

      await provider.sandbox.getById(sandboxRecord().id);

      // getById also reads the egress pointer afterwards, on the same host.
      expect(urls()[0]).toBe(`${CUSTOM_BASE}/sandboxes/${sandboxRecord().id}`);
      expect(urls().every((url) => url.startsWith(CUSTOM_BASE))).toBe(true);
      expectNothingRegional();
    });

    it("should follow MIOSA_BASE_URL the same way", async () => {
      process.env.MIOSA_BASE_URL = CUSTOM_BASE;
      try {
        customControlPlane();
        const provider = miosa({ apiKey: API_KEY });

        const sandbox = await provider.sandbox.create();
        await sandbox.runCommand("node -v");
        await sandbox.destroy();

        expect(urls().every((url) => url.startsWith(CUSTOM_BASE))).toBe(true);
        expectNothingRegional();
      } finally {
        delete process.env.MIOSA_BASE_URL;
      }
    });

    it("should not warm a regional client when the provider is constructed", () => {
      miosa({ apiKey: API_KEY, baseUrl: CUSTOM_BASE });

      expect(runnerSpies.constructed).toEqual([]);
    });

    it("should not warm a regional client when the module is imported", async () => {
      process.env.MIOSA_API_KEY = API_KEY;
      process.env.MIOSA_BASE_URL = CUSTOM_BASE;
      try {
        vi.resetModules();
        await import("../index");

        expect(runnerSpies.constructed).toEqual([]);
      } finally {
        delete process.env.MIOSA_API_KEY;
        delete process.env.MIOSA_BASE_URL;
      }
    });

    it("should warm the regional client on import when the base URL is the default API", async () => {
      process.env.MIOSA_API_KEY = API_KEY;
      try {
        vi.resetModules();
        await import("../index");

        expect(runnerSpies.constructed).toHaveLength(1);
      } finally {
        delete process.env.MIOSA_API_KEY;
      }
    });

    it("should still use the regional endpoint for the default API written with a trailing slash", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, baseUrl: `${DEFAULT_BASE_URL}/` });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["runnerMode: true", { runnerMode: true as const }],
      [
        "a runnerBaseDomain",
        { runnerBaseDomain: "run.staging.internal" },
      ],
    ])("should use the regional endpoint with a custom base URL when asked by %s", async (_name, extra) => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, baseUrl: CUSTOM_BASE, ...extra });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should use the regional endpoint with a custom base URL when MIOSA_RUNNER_MODE=1", async () => {
      process.env.MIOSA_RUNNER_MODE = "1";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, baseUrl: CUSTOM_BASE });

      await provider.sandbox.create();

      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);
    });

    it("should let runnerMode: false win over a runnerBaseDomain", async () => {
      customControlPlane();
      const provider = miosa({
        apiKey: API_KEY,
        baseUrl: CUSTOM_BASE,
        runnerMode: false,
        runnerBaseDomain: "run.staging.internal",
      });

      await provider.sandbox.create();

      expectNothingRegional();
    });
  });

  describe("create", () => {
    it("should unwrap the runner's create response the same way as the control plane", async () => {
      const record = sandboxRecord();
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: record.id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: { data: record }, // control-plane-shaped body, per C2
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      const sandbox = await provider.sandbox.create({ name: "ci-run" });

      expect(sandbox.sandboxId).toBe(record.id);
      expect(sandbox.provider).toBe("miosa");
      expect(runnerSpies.createSandbox).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ci-run", wait: true })
      );
    });

    it("should throw when the runner's create response carries no id", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: "",
        runnerUrl: "https://3.run-us.miosa.ai",
        data: { state: "running" },
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      await expect(provider.sandbox.create()).rejects.toThrow(/without an id/);
    });

    it("should hand a shape the regional endpoint does not serve to the account API", async () => {
      const record = sandboxRecord();
      fetchMock.mockResolvedValueOnce(jsonResponse(record, 201));
      // The SDK routes shapes the regional endpoint does not carry straight
      // to fallbackCreate without reaching the network, so emulating that
      // call is how the wiring is exercised here.
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create({
        vcpus: 8,
        memory: 16384,
      });

      expect(sandbox.sandboxId).toBe(record.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url] = fetchMock.mock.calls[0] as [string];
      expect(url).toContain("/sandboxes");
    });

    it("should keep exec and destroy on the account API for a fallback-created sandbox", async () => {
      const record = sandboxRecord();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(
          jsonResponse({
            data: { stdout: "v20.20.2\n", stderr: "", exit_code: 0 },
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ data: {} }));
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create({
        vcpus: 8,
        memory: 16384,
      });
      await sandbox.runCommand("node -v");
      await sandbox.destroy();

      // The sandbox lives on the account API, so nothing may address the
      // regional endpoint for it.
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
    });

    it("should use the account API when the regional endpoint is unreachable", async () => {
      const record = sandboxRecord();
      fetchMock.mockResolvedValueOnce(jsonResponse(record, 201));
      runnerSpies.createSandbox.mockRejectedValueOnce(
        new RunnerConnectError(
          "run-us.miosa.ai",
          "10.0.0.1",
          Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        ),
      );
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(sandbox.sandboxId).toBe(record.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should not fall back on a failure that may follow a provisioned sandbox - no double creates", async () => {
      runnerSpies.createSandbox.mockRejectedValueOnce(
        new Error("runner request failed with 500 internal_error"),
      );
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.create()).rejects.toThrow(/internal_error/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("runCommand", () => {
    async function createRunnerSandbox() {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      return provider.sandbox.create();
    }

    it("should exec through the RunnerClient's buffered exec endpoint", async () => {
      const sandbox = await createRunnerSandbox();
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "hello\n",
        stderr: "",
        exit_code: 0,
      });

      const result = await sandbox.runCommand("echo hello", {
        cwd: "/workspace",
        env: { NODE_ENV: "test" },
        timeout: 30_000,
      });

      expect(runnerSpies.exec).toHaveBeenCalledWith(
        sandbox.sandboxId,
        "echo hello",
        {
          cwd: "/workspace",
          env: { NODE_ENV: "test" },
          timeout: 30,
          timeoutMs: 150_000,
        },
      );
      expect(result.stdout).toBe("hello\n");
      expect(result.exitCode).toBe(0);
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should return a non-zero exit code and stderr from buffered exec", async () => {
      const sandbox = await createRunnerSandbox();
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "",
        stderr: "boom",
        exit_code: 1,
      });

      const result = await sandbox.runCommand("false");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("boom");
    });

    it("should throw with the runner's error on cause when the runner rejects", async () => {
      const sandbox = await createRunnerSandbox();
      const rejection = new Error("runner request failed with 503 runtime_busy");
      runnerSpies.exec.mockRejectedValueOnce(rejection);

      const run = sandbox.runCommand("echo hi");
      await expect(run).rejects.toThrow(/MIOSA runCommand failed: .*runtime_busy/);
      await expect(run).rejects.toMatchObject({ cause: rejection });
    });

    it("should wait for a launching sandbox before running the exec", async () => {
      // Runner create can answer while the machine is still coming up (state
      // "starting"); the readiness poll rides out the launch with fast
      // backoff, then caches readiness so subsequent commands skip GET.
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ state: "starting" }),
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();
      runnerSpies.get
        .mockReset()
        .mockRejectedValueOnce(
          Object.assign(new Error("not provisioned"), { status: 404 })
        )
        .mockResolvedValue({ state: "ready" });
      runnerSpies.exec
        .mockResolvedValueOnce({ stdout: "warm\n", stderr: "", exit_code: 0 })
        .mockResolvedValueOnce({ stdout: "second\n", stderr: "", exit_code: 0 });

      const result = await sandbox.runCommand("echo warm");
      const second = await sandbox.runCommand("echo second");

      expect(runnerSpies.get).toHaveBeenCalledTimes(2);
      expect(runnerSpies.exec).toHaveBeenCalledTimes(2);
      expect(result.stdout).toBe("warm\n");
      expect(result.exitCode).toBe(0);
      expect(second.stdout).toBe("second\n");
    });

    it("should throw when a launching sandbox is stopping instead of running it", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ state: "starting" }),
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();
      runnerSpies.get.mockResolvedValue({ state: "stopping" });

      await expect(sandbox.runCommand("echo hi")).rejects.toThrow(/stopping/);
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
    });
  });

  describe("destroy", () => {
    it("should destroy through the RunnerClient for a regionally-created sandbox", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      runnerSpies.destroySandbox.mockResolvedValueOnce(undefined);
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      await provider.sandbox.destroy(sandbox.sandboxId);

      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith(
        sandbox.sandboxId
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should treat a sandbox missing from both endpoints as already destroyed", async () => {
      // Nothing this process created, and neither endpoint claims it: the
      // account API's 404 alone would not settle it, because a regional 404 is
      // what an account-owned sandbox looks like from the wrong endpoint.
      const notFound = Object.assign(
        new Error("runner request failed with 404"),
        { status: 404 }
      );
      runnerSpies.destroySandbox.mockRejectedValueOnce(notFound);
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      await expect(provider.sandbox.destroy("gone")).resolves.toBeUndefined();

      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith("gone");
    });

    it("should propagate a non-404 runner error", async () => {
      const forbidden = Object.assign(
        new Error("runner request failed with 403"),
        { status: 403 }
      );
      runnerSpies.destroySandbox.mockRejectedValueOnce(forbidden);
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      await expect(provider.sandbox.destroy("sb-1")).rejects.toThrow(/403/);
    });

    it("should retry a SANDBOX_BUSY destroy until the lifecycle op drains", async () => {
      // SANDBOX_BUSY is a refusal, not an attempted destroy: an exec was
      // still running when the first delete arrived. Retrying rides out the
      // drain instead of reporting a leak.
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      runnerSpies.destroySandbox
        .mockRejectedValueOnce(
          Object.assign(
            new Error(
              "SANDBOX_BUSY: Another lifecycle operation is in progress for this sandbox",
            ),
            { status: 409, code: "SANDBOX_BUSY" },
          ),
        )
        .mockRejectedValueOnce(
          Object.assign(
            new Error(
              "SANDBOX_BUSY: Another lifecycle operation is in progress for this sandbox",
            ),
            { status: 409, code: "SANDBOX_BUSY" },
          ),
        )
        .mockResolvedValueOnce(undefined);
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      await provider.sandbox.destroy(sandbox.sandboxId);

      expect(runnerSpies.destroySandbox).toHaveBeenCalledTimes(3);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should retry a SANDBOX_BUSY destroy with fast exponential backoff (50 -> 100 -> 250 -> 500ms)", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const attemptTimes: number[] = [];
      runnerSpies.destroySandbox.mockImplementation(async () => {
        attemptTimes.push(Date.now());
        if (attemptTimes.length <= 5) {
          throw Object.assign(
            new Error(
              "SANDBOX_BUSY: Another lifecycle operation is in progress for this sandbox",
            ),
            { status: 409, code: "SANDBOX_BUSY" },
          );
        }
        return undefined;
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const destroying = provider.sandbox.destroy(sandbox.sandboxId);
        await vi.advanceTimersByTimeAsync(50 + 100 + 250 + 500 + 500);
        await destroying;
      } finally {
        vi.useRealTimers();
      }

      expect(attemptTimes).toHaveLength(6);
      const gaps = attemptTimes
        .slice(1)
        .map((time, index) => time - attemptTimes[index]!);
      expect(gaps).toEqual([50, 100, 250, 500, 500]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should retry a 429 rate-limited destroy without Retry-After using gentler backoff (500 -> 1000 -> 2000ms)", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const attemptTimes: number[] = [];
      runnerSpies.destroySandbox.mockImplementation(async () => {
        attemptTimes.push(Date.now());
        if (attemptTimes.length <= 4) {
          throw Object.assign(
            new Error("runner request failed with 429 rate_limited"),
            { status: 429, code: "rate_limited", isRateLimited: true },
          );
        }
        return undefined;
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const destroying = provider.sandbox.destroy(sandbox.sandboxId);
        await vi.advanceTimersByTimeAsync(500 + 1_000 + 2_000 + 2_000);
        await destroying;
      } finally {
        vi.useRealTimers();
      }

      expect(attemptTimes).toHaveLength(5);
      const gaps = attemptTimes
        .slice(1)
        .map((time, index) => time - attemptTimes[index]!);
      expect(gaps).toEqual([500, 1_000, 2_000, 2_000]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should honor Retry-After up to the remaining budget on a 429 destroy refusal", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const attemptTimes: number[] = [];
      runnerSpies.destroySandbox.mockImplementation(async () => {
        attemptTimes.push(Date.now());
        if (attemptTimes.length === 1) {
          throw Object.assign(
            new Error("runner request failed with 429 rate_limited"),
            { status: 429, code: "rate_limited", headers: { "retry-after": "3" } },
          );
        }
        if (attemptTimes.length === 2) {
          throw Object.assign(
            new Error("runner request failed with 429 rate_limited"),
            { status: 429, code: "rate_limited", headers: { "retry-after": "0.3" } },
          );
        }
        return undefined;
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const destroying = provider.sandbox.destroy(sandbox.sandboxId);
        await vi.advanceTimersByTimeAsync(2_999);
        expect(attemptTimes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1 + 300);
        await destroying;
      } finally {
        vi.useRealTimers();
      }

      expect(attemptTimes).toHaveLength(3);
      const gaps = attemptTimes
        .slice(1)
        .map((time, index) => time - attemptTimes[index]!);
      expect(gaps).toEqual([3_000, 300]);
    });

    it("should bound a Retry-After longer than the remaining destroy budget", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const attemptTimes: number[] = [];
      runnerSpies.destroySandbox.mockImplementation(async () => {
        attemptTimes.push(Date.now());
        throw Object.assign(
          new Error("runner request failed with 429 rate_limited"),
          { status: 429, code: "rate_limited", headers: { "retry-after": "120" } },
        );
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const settled = provider.sandbox
          .destroy(sandbox.sandboxId)
          .then(() => undefined, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(59_999);
        expect(attemptTimes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        const error = (await settled) as Error;
        expect(error.message).toContain("429");
      } finally {
        vi.useRealTimers();
      }

      expect(attemptTimes).toHaveLength(2);
      expect(attemptTimes[1]! - attemptTimes[0]!).toBe(60_000);
    });

    it("should delete an untracked sandbox through the account API instead of trusting a regional 404", async () => {
      // The sandbox was created in another process, so there is no recorded
      // origin. The regional endpoint does not own it and answers 404 - which
      // used to be reported as success while the sandbox kept running.
      const notFound = Object.assign(
        new Error("runner request failed with 404"),
        { status: 404 }
      );
      runnerSpies.destroySandbox.mockRejectedValueOnce(notFound);
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }));
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      await provider.sandbox.destroy("sb-untracked");

      const [url, init] = fetchMock.mock.calls[0] as [string, { method: string }];
      expect(url).toBe(`${DEFAULT_BASE_URL}/sandboxes/sb-untracked`);
      expect(init.method).toBe("DELETE");
      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
    });

    it("should keep the recorded origin when a destroy fails transiently", async () => {
      const record = sandboxRecord();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ error: "runtime_busy" }, 503))
        .mockResolvedValueOnce(jsonResponse({ data: {} }));
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create({ vcpus: 8, memory: 16384 });

      await expect(provider.sandbox.destroy(sandbox.sandboxId)).rejects.toThrow(
        /503/
      );
      await provider.sandbox.destroy(sandbox.sandboxId);

      // Both attempts reached the account API. Forgetting the origin after the
      // failure would have sent the retry to the regional endpoint, where a
      // 404 reads as "already destroyed".
      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
      const deleteUrls = fetchMock.mock.calls
        .map((call) => String(call[0]))
        .filter((url) => url.endsWith(`/sandboxes/${sandbox.sandboxId}`));
      expect(deleteUrls).toHaveLength(2);
    });
  });

  describe("reattaching a sandbox created through the account API", () => {
    async function createFallbackSandbox(provider: ReturnType<typeof miosa>) {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      return provider.sandbox.create({ vcpus: 8, memory: 16384 });
    }

    it("should keep a fallback-created sandbox on the account API when it is fetched by id", async () => {
      const record = sandboxRecord();
      const provider = miosa({ apiKey: API_KEY });
      const created = await createFallbackSandbox(provider);

      fetchMock
        .mockResolvedValueOnce(jsonResponse(record))
        // getById reads the sandbox's egress state (download, then read); a fresh sandbox has none.
        .mockResolvedValueOnce(jsonResponse({ error: { code: "NOT_FOUND", message: "no file" } }, 404))
        .mockResolvedValueOnce(jsonResponse({ error: { code: "NOT_FOUND", message: "no file" } }, 404))
        .mockResolvedValueOnce(
          jsonResponse({
            data: { stdout: "ok\n", stderr: "", exit_code: 0 },
          })
        );

      const reattached = await provider.sandbox.getById(created.sandboxId);
      expect(reattached).not.toBeNull();
      await expect(reattached!.runCommand("echo ok")).resolves.toMatchObject({ stdout: "ok\n", exitCode: 0 });

      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      const [execUrl] = fetchMock.mock.calls.at(-1) as [string];
      expect(execUrl).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/exec`
      );
    });

    it("should keep a fallback-created sandbox on the account API when it is listed", async () => {
      const record = sandboxRecord();
      const provider = miosa({ apiKey: API_KEY });
      await createFallbackSandbox(provider);

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [record] }))
        .mockResolvedValueOnce(
          jsonResponse({
            data: { stdout: "ok\n", stderr: "", exit_code: 0 },
          })
        );

      const [listed] = await provider.sandbox.list();
      await listed.runCommand("echo ok");

      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      const [execUrl] = fetchMock.mock.calls.at(-1) as [string];
      expect(execUrl).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/exec`
      );
    });
  });

  describe("operations the runner does not cover yet", () => {
    it("should still list sandboxes over the control plane when runnerMode: true", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [sandboxRecord()] })
      );
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });

      const sandboxes = await provider.sandbox.list();

      expect(sandboxes).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
    });

    it("should still expose a port over the control plane when runnerMode: true", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY, runnerMode: true });
      const sandbox = await provider.sandbox.create();

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ url: "https://preview.example.miosa.ai" })
      );
      const url = await sandbox.getUrl({ port: 3000 });

      expect(url).toBe("https://preview.example.miosa.ai");
      const [requestUrl] = fetchMock.mock.calls.at(-1) as [string];
      expect(requestUrl).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/expose`
      );
    });
  });

  // The tests below run the SDK's real RunnerClient against an in-memory
  // transport, so the regional endpoint's own create logic - client-side
  // shape checks, `400 RUNNER_UNSUPPORTED_REQUEST`, retrying the next runner
  // address on a `429` - runs exactly as it does in production.
  describe("against the SDK's runner client", () => {
    type RunnerCall = {
      addressIndex: number;
      method: string;
      path: string;
      body?: string;
    };
    type RunnerReply = {
      status: number;
      headers?: Record<string, string>;
      body?: unknown;
    };

    const RUNNER_URL = "https://a.run-us.miosa.ai";
    let runnerCalls: RunnerCall[];

    /** Two runner addresses; `reply` scripts every non-/healthz request. */
    function useRunners(
      reply: (call: RunnerCall) => RunnerReply | Promise<RunnerReply>,
      options: { addressCount?: () => Promise<number> } = {},
    ): void {
      runnerCalls = [];
      runnerSpies.transport = {
        protocol: "h2",
        prewarm: () => undefined,
        addressCount: options.addressCount ?? (async () => 2),
        ready: async () => undefined,
        request: async (
          _hostname: string,
          addressIndex: number,
          _authority: string,
          path: string,
          init: { method: string; body?: unknown },
        ) => {
          if (path === "/healthz") {
            return { status: 200, headers: {}, body: "{}" };
          }
          const call: RunnerCall = {
            addressIndex,
            method: init.method,
            path,
            ...(init.body !== undefined ? { body: String(init.body) } : {}),
          };
          runnerCalls.push(call);
          // The adapter's pre-exec readiness poll is adapter plumbing, not
          // part of the test's script: every sandbox answers `ready`.
          if (
            call.method === "GET" &&
            /^\/api\/v1\/sandboxes\/[^/]+$/.test(call.path)
          ) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                status: "ok",
                result: { instance_id: call.path.split("/").pop(), state: "ready" },
              }),
            };
          }
          const scripted = await reply(call);
          return {
            status: scripted.status,
            headers: scripted.headers ?? {},
            body:
              scripted.body === undefined ? "" : JSON.stringify(scripted.body),
          };
        },
        streamRequest: async (
          _hostname: string,
          addressIndex: number,
          _authority: string,
          path: string,
          init: { method: string; body?: unknown },
        ) => {
          const call: RunnerCall = {
            addressIndex,
            method: init.method,
            path,
            ...(init.body !== undefined ? { body: String(init.body) } : {}),
          };
          runnerCalls.push(call);
          const scripted = await reply(call);
          // >=400 answers the way sendToSandboxStream expects: the raw error
          // body as chunks. 2xx is SSE `data:` lines of exec events.
          return {
            status: scripted.status,
            headers: scripted.headers ?? {},
            chunks: singleChunk(
              scripted.status >= 400
                ? JSON.stringify(scripted.body ?? {})
                : execSse(scripted),
            ),
          };
        },
        close: async () => undefined,
      } as unknown as ScriptedTransport;
    }

    const runnerCreated = (): RunnerReply => ({
      status: 201,
      headers: { "soma-runner-url": RUNNER_URL },
      body: sandboxRecord(),
    });
    const runnerRefused = (status: number, code: string): RunnerReply => ({
      status,
      body: { error: code },
    });
    const runnerExecOk = (): RunnerReply => ({
      status: 200,
      body: { stdout: "from-runner\n", stderr: "", exit_code: 0 },
    });

    /** Serves the account API for every sandbox operation a test makes. */
    function useAccountApi(): void {
      fetchMock.mockImplementation(
        async (url: string, init?: { method?: string }) => {
          const method = init?.method ?? "GET";
          if (url.endsWith("/exec")) {
            return jsonResponse({
              data: { stdout: "from-account-api\n", stderr: "", exit_code: 0 },
            });
          }
          if (method === "DELETE") return jsonResponse({ data: {} });
          return jsonResponse(sandboxRecord(), method === "POST" ? 201 : 200);
        },
      );
    }

    function accountApiCalls(): Array<{ method: string; path: string }> {
      return fetchMock.mock.calls.map(([url, init]) => ({
        method: (init as { method?: string } | undefined)?.method ?? "GET",
        path: String(url).replace(DEFAULT_BASE_URL, ""),
      }));
    }

    function runnerCreates(): RunnerCall[] {
      return runnerCalls.filter(
        (call) => call.method === "POST" && call.path === "/api/v1/sandboxes",
      );
    }

    /**
     * Runs every per-sandbox operation the provider routes by origin and
     * asserts each one reached the account API and none reached a runner.
     */
    async function expectWholeLifeOnAccountApi(
      provider: ReturnType<typeof miosa>,
      sandbox: Awaited<ReturnType<ReturnType<typeof miosa>["sandbox"]["create"]>>,
    ): Promise<void> {
      const id = sandbox.sandboxId;
      const created = await sandbox.runCommand("node -v");
      const reattached = await provider.sandbox.getById(id);
      const viaReattached = await reattached!.runCommand("node -v");
      await provider.sandbox.destroy(id);

      expect(created.stdout).toBe("from-account-api\n");
      expect(viaReattached.stdout).toBe("from-account-api\n");
      expect(accountApiCalls()).toEqual(
        expect.arrayContaining([
          { method: "POST", path: `/sandboxes/${id}/exec` },
          { method: "GET", path: `/sandboxes/${id}` },
          { method: "DELETE", path: `/sandboxes/${id}` },
        ]),
      );
      expect(
        runnerCalls.filter((call) => call.path.startsWith(`/api/v1/sandboxes/${id}`)),
      ).toEqual([]);
    }

    it("should create a large sandbox on the account API and keep its whole life there", async () => {
      // The runner refuses this shape; whether the SDK short-circuits it
      // client-side or the runner answers 400, the account API must own it.
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(400, "RUNNER_UNSUPPORTED_REQUEST")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create({ vcpus: 8, memory: 16384 });

      const [createCall] = fetchMock.mock.calls;
      expect(String(createCall?.[0])).toBe(`${DEFAULT_BASE_URL}/sandboxes`);
      expect(
        JSON.parse(String((createCall?.[1] as { body?: string }).body)),
      ).toMatchObject({ size: "large" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should fall back to the account API on a runner 400 RUNNER_UNSUPPORTED_REQUEST and keep the sandbox there", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(400, "RUNNER_UNSUPPORTED_REQUEST")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      // The runner itself answered this one.
      expect(runnerCreates()).toHaveLength(1);
      expect(accountApiCalls()[0]).toEqual({ method: "POST", path: "/sandboxes" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should retry the other runner on a 429 and stay on the runner when it accepts", async () => {
      useRunners((call) => {
        if (call.method === "POST" && call.path === "/api/v1/sandboxes") {
          return call.addressIndex === 0
            ? runnerRefused(429, "rate_limited")
            : runnerCreated();
        }
        return runnerExecOk();
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();
      const result = await sandbox.runCommand("node -v");

      expect(runnerCreates().map((call) => call.addressIndex)).toEqual([0, 1]);
      expect(result.stdout).toBe("from-runner\n");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall back to the account API when every runner answers 429 and keep the sandbox there", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(429, "rate_limited")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      // Both runners were asked before the account API took it.
      expect(runnerCreates().map((call) => call.addressIndex)).toEqual([0, 1]);
      expect(accountApiCalls()[0]).toEqual({ method: "POST", path: "/sandboxes" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should fall back to the account API when every runner is at capacity", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(429, "runtime_busy")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(runnerCreates()).toHaveLength(2);
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should fall back to the account API when no runner can be connected to", async () => {
      useRunners(() => {
        throw new RunnerConnectError(
          "run-us.miosa.ai",
          "10.0.0.1",
          Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        );
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(runnerCreates()).toHaveLength(2);
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should fall back to the account API when the runners do not know the key yet", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(401, "unauthorized")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(accountApiCalls()[0]).toEqual({ method: "POST", path: "/sandboxes" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should not send the create to the account API after a connection reset that may have followed delivery", async () => {
      useRunners(() => {
        throw Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        });
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.create()).rejects.toThrow(/ECONNRESET/);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should not send the create to the account API after a timeout that may have followed delivery", async () => {
      useRunners(() => {
        throw new RunnerTimeoutError("run-us.miosa.ai", "/api/v1/sandboxes", 30_000);
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.create()).rejects.toThrow(/timed out/);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall back to the account API when every runner is feed-stale", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(503, "feed_stale")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(runnerCreates()).toHaveLength(2);
      expect(accountApiCalls()[0]).toEqual({ method: "POST", path: "/sandboxes" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should fall back to the account API when the regional hostname does not resolve", async () => {
      useRunners(() => runnerExecOk(), {
        addressCount: async () => {
          throw Object.assign(
            new Error("getaddrinfo ENOTFOUND run-us.miosa.ai"),
            { code: "ENOTFOUND" },
          );
        },
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();

      expect(accountApiCalls()[0]).toEqual({ method: "POST", path: "/sandboxes" });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    it("should rethrow a runner failure that may follow a provisioned sandbox", async () => {
      useRunners(() => runnerRefused(500, "internal_error"));
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.create()).rejects.toThrow(/internal_error/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should keep a runner-created sandbox on the runner for exec and destroy", async () => {
      useRunners((call) => {
        if (call.method === "POST" && call.path === "/api/v1/sandboxes") {
          return runnerCreated();
        }
        if (call.method === "DELETE") return { status: 200, body: {} };
        return runnerExecOk();
      });
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();
      const result = await sandbox.runCommand("node -v");
      await provider.sandbox.destroy(sandbox.sandboxId);

      expect(result.stdout).toBe("from-runner\n");
      expect(runnerCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "POST /api/v1/sandboxes",
        `POST /api/v1/sandboxes/${sandbox.sandboxId}/exec`,
        `DELETE /api/v1/sandboxes/${sandbox.sandboxId}`,
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should attempt custom OCI image creates on the runner and fall back to the account API on 400 RUNNER_UNSUPPORTED_REQUEST", async () => {
      useRunners((call) =>
        call.method === "POST" && call.path === "/api/v1/sandboxes"
          ? runnerRefused(400, "RUNNER_UNSUPPORTED_REQUEST")
          : runnerExecOk(),
      );
      useAccountApi();
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create({
        image: "python:3.12-slim",
      });

      expect(runnerCreates()).toHaveLength(1);
      expect(JSON.parse(runnerCreates()[0]?.body ?? "{}")).toMatchObject({
        image: "python:3.12-slim",
      });
      expect(accountApiCalls()[0]).toEqual({
        method: "POST",
        path: "/sandboxes",
      });
      await expectWholeLifeOnAccountApi(provider, sandbox);
    });

    describe("a command refused while another command runs", () => {
      // MIOSA refuses an exec that arrives while another command still holds
      // the sandbox ("another command is executing in this sandbox; retry
      // shortly"). It happens most in a sandbox's first moments, while a
      // client's own setup command is still running. Ways sending the command
      // again could go wrong, each checked here or, for the account API, in
      // index.test.ts:
      //  1. The refusal isn't recognised. The runner sends it as
      //     {"error": {"code", "message"}} and no code is documented for it,
      //     so its message alone has to be enough, and SANDBOX_BUSY alone too.
      //  2. A command runs twice. Only this refusal, which comes back before
      //     the command starts, is sent again. Anything else is thrown after
      //     one try, as before.
      //  3. The retry outlives the command. It stops at the command's own
      //     timeout, and after 30s when the command has none or a longer one.
      //  4. The retry hammers MIOSA. It waits 250ms, then twice as long each
      //     time, never more than 2s, and never past the end of the budget.
      //  5. The last refusal loses its meaning. It's thrown as MIOSA sent it,
      //     on `cause`.
      //  6. Each refused try leaves its stream-stall timer running for the
      //     command's whole budget (2.5 minutes by default).
      const BUSY_MESSAGE =
        "another command is executing in this sandbox; retry shortly";
      const busy = (error: { code?: string; message: string }): RunnerReply => ({
        status: 409,
        body: { error },
      });
      let execTimes: number[];

      /** A runner sandbox whose nth exec (from 0) gets `answer(n)`. */
      async function runnerSandbox(answer: (attempt: number) => RunnerReply) {
        execTimes = [];
        useRunners((call) => {
          if (call.method === "POST" && call.path === "/api/v1/sandboxes") {
            return runnerCreated();
          }
          if (call.path.endsWith("/exec") || call.path.endsWith("/exec/stream")) {
            execTimes.push(Date.now());
            return answer(execTimes.length - 1);
          }
          return { status: 200, body: {} };
        });
        useAccountApi();
        return miosa({ apiKey: API_KEY }).sandbox.create();
      }

      const gaps = (times: number[]) =>
        times.slice(1).map((time, index) => time - times[index]!);

      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ["its message", { message: BUSY_MESSAGE }],
        [
          "SANDBOX_BUSY",
          {
            code: "SANDBOX_BUSY",
            message: "Another lifecycle operation is in progress for this sandbox",
          },
        ],
      ])(
        "should send the command again, once the other command ends, when MIOSA refuses it by %s",
        async (_by, error) => {
          const sandbox = await runnerSandbox((attempt) =>
            attempt < 2 ? busy(error) : runnerExecOk(),
          );

          const result = await sandbox.runCommand("node -v");

          expect(result).toMatchObject({ stdout: "from-runner\n", exitCode: 0 });
          expect(execTimes).toHaveLength(3);
          expect(runnerCalls.filter((call) => call.method === "GET")).toHaveLength(0);
          expect(fetchMock).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["a sandbox that isn't running", busy({ code: "SANDBOX_NOT_RUNNING", message: "sandbox is not running" })],
        ["a runner error", { status: 500, body: { error: { code: "INTERNAL", message: "exec failed" } } }],
      ])("should send the command once when MIOSA answers %s", async (_what, reply) => {
        const sandbox = await runnerSandbox(() => reply);

        await expect(sandbox.runCommand("node -v")).rejects.toThrow(
          /MIOSA runCommand failed/,
        );
        expect(execTimes).toHaveLength(1);
      });

      it("should stop at the command's timeout, waiting 250ms, then twice as long, at most 2s", async () => {
        const sandbox = await runnerSandbox(() => busy({ message: BUSY_MESSAGE }));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

        const settled = sandbox
          .runCommand("node -v", { timeout: 6_000 })
          .then(() => undefined, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5_999);
        expect(execTimes).toHaveLength(6);
        await vi.advanceTimersByTimeAsync(1);
        const error = (await settled) as Error & { cause?: unknown };

        expect(gaps(execTimes)).toEqual([250, 500, 1_000, 2_000, 2_000, 250]);
        expect(error.message).toBe(`MIOSA runCommand failed: ${BUSY_MESSAGE}`);
        expect(error.cause).toMatchObject({ status: 409, message: BUSY_MESSAGE });
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each([
        ["no timeout", undefined],
        ["a longer timeout", 120_000],
      ])("should stop after 30s for a command with %s", async (_what, timeout) => {
        const sandbox = await runnerSandbox(() => busy({ message: BUSY_MESSAGE }));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

        let error: unknown;
        void sandbox
          .runCommand("node -v", timeout === undefined ? undefined : { timeout })
          .catch((thrown: unknown) => {
            error = thrown;
          });
        await vi.advanceTimersByTimeAsync(29_999);
        expect(error).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);

        expect(error).toBeInstanceOf(Error);
        expect(execTimes.at(-1)! - execTimes[0]!).toBe(30_000);
      });
    });
  });

  describe("destroying an id this process did not create, with the regional endpoint off", () => {
    const FOREIGN_ID = "f0f0f0f0-0000-0000-0000-000000000009";

    function accountApiAnswers(status: number): void {
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { code: "NOT_FOUND" } }, status),
      );
    }

    it("should delete a regional sandbox the account API does not know", async () => {
      runnerSpies.destroySandbox.mockResolvedValue({});
      accountApiAnswers(404);
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await provider.sandbox.destroy(FOREIGN_ID);

      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith(FOREIGN_ID);
    });

    it("should stop at the account API when it deletes the sandbox", async () => {
      accountApiAnswers(200);
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await provider.sandbox.destroy(FOREIGN_ID);

      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
    });

    it("should treat an id both endpoints do not know as already destroyed", async () => {
      runnerSpies.destroySandbox.mockRejectedValue(
        Object.assign(new Error("not found"), { status: 404 }),
      );
      accountApiAnswers(404);
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await expect(provider.sandbox.destroy(FOREIGN_ID)).resolves.toBeUndefined();
    });

    it("should raise a regional failure instead of reporting the sandbox destroyed", async () => {
      runnerSpies.destroySandbox.mockRejectedValue(
        Object.assign(new Error("boom"), { status: 500 }),
      );
      accountApiAnswers(404);
      const provider = miosa({ apiKey: API_KEY, runnerMode: false });

      await expect(provider.sandbox.destroy(FOREIGN_ID)).rejects.toThrow(/boom/);
    });

    it("should not send a custom control plane's key to the regional endpoint", async () => {
      accountApiAnswers(404);
      const provider = miosa({
        apiKey: API_KEY,
        runnerMode: false,
        baseUrl: "https://api.example.test/api/v1",
      });

      await provider.sandbox.destroy(FOREIGN_ID);

      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
    });
  });

  describe("connection warm-up", () => {
    it("should warm the runner client as soon as the provider is constructed", async () => {
      miosa({ apiKey: API_KEY });

      // No sandbox operation has run; only the warm-up can have built it.
      await vi.waitFor(() => expect(runnerSpies.constructed).toHaveLength(1));
      expect(runnerSpies.constructed[0]?.apiKey).toBe(API_KEY);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should warm the runner client when the module is imported with a usable key", async () => {
      vi.stubEnv("MIOSA_API_KEY", API_KEY);
      vi.resetModules();
      try {
        const fresh = await import("../index");

        // Importing is the only thing that has happened: no provider exists.
        await vi.waitFor(() => expect(runnerSpies.constructed).toHaveLength(1));
        expect(runnerSpies.constructed[0]?.apiKey).toBe(API_KEY);
        await fresh.closeMiosaRunnerConnections();
        fresh.closeMiosaConnections();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("should not warm a runner client on import when opted out", async () => {
      vi.stubEnv("MIOSA_API_KEY", API_KEY);
      vi.stubEnv("MIOSA_RUNNER_MODE", "0");
      vi.resetModules();
      try {
        const fresh = await import("../index");
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(runnerSpies.constructed).toHaveLength(0);
        fresh.closeMiosaConnections();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("should not warm a runner client when opted out", async () => {
      miosa({ apiKey: API_KEY, runnerMode: false });
      process.env.MIOSA_RUNNER_MODE = "0";
      miosa({ apiKey: API_KEY });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(runnerSpies.constructed).toHaveLength(0);
    });
  });

  describe("opting out", () => {
    it.each([
      ["runnerMode: false", { runnerMode: false }, undefined],
      ["MIOSA_RUNNER_MODE=0", {}, "0"],
    ])(
      "should send every sandbox operation to the account API with %s",
      async (_label, extra, env) => {
        if (env !== undefined) process.env.MIOSA_RUNNER_MODE = env;
        fetchMock.mockImplementation(
          async (url: string, init?: { method?: string }) => {
            const method = init?.method ?? "GET";
            if (url.endsWith("/exec")) {
              return jsonResponse({
                data: { stdout: "ok\n", stderr: "", exit_code: 0 },
              });
            }
            if (url.endsWith("/sandboxes") && method === "GET") {
              return jsonResponse({ data: [sandboxRecord()] });
            }
            if (method === "DELETE") return jsonResponse({ data: {} });
            return jsonResponse(sandboxRecord(), method === "POST" ? 201 : 200);
          },
        );
        const provider = miosa({ apiKey: API_KEY, ...extra });

        const sandbox = await provider.sandbox.create();
        await sandbox.runCommand("node -v");
        const reattached = await provider.sandbox.getById(sandbox.sandboxId);
        await reattached!.runCommand("node -v");
        const [listed] = await provider.sandbox.list();
        await listed!.runCommand("node -v");
        await provider.sandbox.destroy(sandbox.sandboxId);

        const id = sandbox.sandboxId;
        const urls = fetchMock.mock.calls.map(([url]) => String(url));
        expect(urls.every((url) => url.startsWith(`${DEFAULT_BASE_URL}/`))).toBe(
          true,
        );
        expect(
          fetchMock.mock.calls
            .map(
              ([url, init]) =>
                `${(init as { method?: string }).method ?? "GET"} ${String(url).replace(DEFAULT_BASE_URL, "")}`,
            )
            // getById also reads the sandbox's egress state file; that is
            // computesdk's own bookkeeping, not routing.
            .filter((call) => !call.includes("/fs/read") && !call.includes("/fs/download")),
        ).toEqual([
          "POST /sandboxes",
          `POST /sandboxes/${id}/exec`,
          `GET /sandboxes/${id}`,
          `POST /sandboxes/${id}/exec`,
          "GET /sandboxes",
          `POST /sandboxes/${id}/exec`,
          `DELETE /sandboxes/${id}`,
        ]);
        expect(runnerSpies.constructed).toHaveLength(0);
        expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
        expect(runnerSpies.execStream).not.toHaveBeenCalled();
        expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();
      },
    );
  });

  // Each test here uses its own sandbox id: the provider records sandbox
  // origins per id for the life of the process, across providers.
  describe("origin tracking across handles and settings", () => {
    const notFound = () =>
      Object.assign(new Error("runner request failed with 404 NOT_FOUND"), {
        status: 404,
        code: "NOT_FOUND",
      });

    const misdirected = () =>
      Object.assign(new Error("runner request failed with 421 misdirected"), {
        status: 421,
        code: "misdirected",
      });

    it("should run a command on the account API for a reattached sandbox the regional endpoint does not own", async () => {
      const id = "b1000000-0000-0000-0000-000000000001";
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith("/exec")
          ? jsonResponse({
              data: { stdout: "from-account-api\n", stderr: "", exit_code: 0 },
            })
          : jsonResponse(sandboxRecord({ id })),
      );
      runnerSpies.exec.mockRejectedValue(notFound());
      const provider = miosa({ apiKey: API_KEY });

      // Created by another process: this one has no record of its origin.
      const sandbox = await provider.sandbox.getById(id);
      const first = await sandbox!.runCommand("echo ok");
      const second = await sandbox!.runCommand("echo ok");

      expect(first.stdout).toBe("from-account-api\n");
      expect(second.stdout).toBe("from-account-api\n");
      // Learned once, then addressed directly.
      expect(runnerSpies.exec).toHaveBeenCalledTimes(1);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(2);
    });

    it("should fall back to the account API when the runner's sandbox GET 404s past the attach window", async () => {
      // Regression test: the readiness poll treats a 404 as "still
      // launching", but a sandbox the runner never owned 404s forever -
      // the poll must give up within the attach grace so the error reaches
      // exec's wrong-endpoint fallback instead of stalling the command.
      const id = "b1000000-0000-0000-0000-000000000005";
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith("/exec")
          ? jsonResponse({
              data: { stdout: "from-account-api\n", stderr: "", exit_code: 0 },
            })
          : jsonResponse(sandboxRecord({ id })),
      );
      runnerSpies.get.mockReset().mockRejectedValue(notFound());
      const provider = miosa({ apiKey: API_KEY });

      vi.useFakeTimers();
      try {
        // getById reads the sandbox's egress state file, and fs calls now
        // cross the same attach grace - advance through it too.
        const getById = provider.sandbox.getById(id);
        await vi.advanceTimersByTimeAsync(60_000);
        const sandbox = await getById;

        const first = sandbox!.runCommand("echo ok");
        await vi.advanceTimersByTimeAsync(60_000);
        vi.useRealTimers();
        const second = await sandbox!.runCommand("echo ok");

        expect((await first).stdout).toBe("from-account-api\n");
        expect(second.stdout).toBe("from-account-api\n");
        // Learned once, then addressed directly.
        expect(runnerSpies.execStream).not.toHaveBeenCalled();
        expect(
          fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
        ).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should not pin the account route when the account API 404s too (regional sandbox still attaching)", async () => {
      // A regional sandbox whose record has not attached yet 404s on BOTH
      // endpoints: the runner 404 alone does not prove account ownership, so
      // the route must only be learned once the account API answers.
      const id = "b1000000-0000-0000-0000-000000000006";
      let execCalls = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/exec")) {
          execCalls += 1;
          return execCalls === 1
            ? jsonResponse({ error: { code: "NOT_FOUND", message: "no sandbox" } }, 404)
            : jsonResponse({
                data: { stdout: "from-account-api\n", stderr: "", exit_code: 0 },
              });
        }
        // A sandbox the account API does not own 404s its fs routes too -
        // the /fs/* calls getById and the adapter make must see that.
        if (url.includes("/fs")) {
          return jsonResponse({ error: { code: "NOT_FOUND", message: "no sandbox" } }, 404);
        }
        return jsonResponse(sandboxRecord({ id }));
      });
      runnerSpies.get.mockReset().mockRejectedValue(notFound());
      const provider = miosa({ apiKey: API_KEY });

      vi.useFakeTimers();
      try {
        const getById = provider.sandbox.getById(id);
        await vi.advanceTimersByTimeAsync(60_000);
        const sandbox = await getById;

        const first = sandbox!.runCommand("echo ok").then(() => null, (e: unknown) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        const firstError = await first;
        const runnerGetsAfterFirst = runnerSpies.get.mock.calls.length;

        const second = sandbox!.runCommand("echo ok");
        await vi.advanceTimersByTimeAsync(60_000);
        const secondResult = await second;

        // The command fails fast while both endpoints 404 — and because the
        // route was not learned, the retry consults the runner again rather
        // than being pinned to the account API.
        expect(firstError).toBeInstanceOf(Error);
        expect(runnerSpies.get.mock.calls.length).toBeGreaterThan(
          runnerGetsAfterFirst,
        );
        expect(secondResult.stdout).toBe("from-account-api\n");
        expect(runnerSpies.execStream).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("should not re-run a reattached command on the account API after an ambiguous regional failure", async () => {
      const id = "b1000000-0000-0000-0000-000000000002";
      fetchMock.mockImplementation(async () => jsonResponse(sandboxRecord({ id })));
      runnerSpies.exec.mockRejectedValue(
        Object.assign(new Error("runner request failed with 500 internal_error"), {
          status: 500,
        }),
      );
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);
      await expect(sandbox!.runCommand("echo ok")).rejects.toThrow(/500 internal_error/);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(0);
    });

    it("should not create twice when the account API create made for the regional endpoint loses its response", async () => {
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      fetchMock.mockRejectedValue(
        Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      );
      const provider = miosa({ apiKey: API_KEY });

      await expect(
        provider.sandbox.create({ vcpus: 8, memory: 16384 }),
      ).rejects.toThrow(/ECONNRESET/);
      // The lost POST may have provisioned a sandbox; it must not be re-sent.
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url) === `${DEFAULT_BASE_URL}/sandboxes` &&
            (init as { method?: string }).method === "POST",
        ),
      ).toHaveLength(1);
    });

    it("should keep a regional sandbox on the regional endpoint after opting out", async () => {
      const id = "b1000000-0000-0000-0000-000000000003";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://b.run-us.miosa.ai",
        data: sandboxRecord({ id }),
      });
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "from-runner\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.destroySandbox.mockResolvedValue({});
      fetchMock.mockImplementation(async () => jsonResponse(sandboxRecord({ id })));
      await miosa({ apiKey: API_KEY }).sandbox.create();

      process.env.MIOSA_RUNNER_MODE = "0";
      const optedOut = miosa({ apiKey: API_KEY });
      const reattached = await optedOut.sandbox.getById(id);
      const result = await reattached!.runCommand("echo ok");
      await optedOut.sandbox.destroy(id);

      expect(result.stdout).toBe("from-runner\n");
      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith(id);
      expect(
        fetchMock.mock.calls.filter(
          ([, init]) => (init as { method?: string }).method === "DELETE",
        ),
      ).toHaveLength(0);
    });

    it("should forget a sandbox's origin once it is destroyed", async () => {
      const id = "b1000000-0000-0000-0000-000000000004";
      runnerSpies.createSandbox.mockImplementationOnce(async () => {
        const fallback = runnerSpies.constructed[0]?.fallbackCreate;
        if (!fallback) throw new Error("fallbackCreate was not wired");
        return await fallback({ size: "large" });
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(sandboxRecord({ id }), 201))
        .mockResolvedValueOnce(jsonResponse({ data: {} }))
        .mockResolvedValueOnce(
          jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
        );
      runnerSpies.destroySandbox.mockRejectedValueOnce(notFound());
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create({ vcpus: 8, memory: 16384 });
      await provider.sandbox.destroy(id);
      expect(runnerSpies.destroySandbox).not.toHaveBeenCalled();

      // The entry is gone, so the id is now as unknown as any other: a second
      // destroy has to consult both endpoints instead of trusting a stale
      // "account" record.
      await provider.sandbox.destroy(id);
      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith(id);
    });

    it("should fall back to the account API on 421 misdirected for a reattached sandbox and cache account ownership", async () => {
      const id = "b1000000-0000-0000-0000-000000000008";
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith("/exec")
          ? jsonResponse({
              data: { stdout: "from-account-api\n", stderr: "", exit_code: 0 },
            })
          : jsonResponse(sandboxRecord({ id })),
      );
      runnerSpies.get.mockReset().mockRejectedValue(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);
      const first = await sandbox!.runCommand("echo ok");
      const second = await sandbox!.runCommand("echo ok");

      expect(first.stdout).toBe("from-account-api\n");
      expect(second.stdout).toBe("from-account-api\n");
      // Learned account ownership on the first 421, then went straight to account API.
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(2);
    });

    it("should fall back to the account API on 421 misdirected for filesystem operations on a reattached sandbox", async () => {
      const id = "b1000000-0000-0000-0000-000000000009";
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/fs/download")) {
          return new Response("hello from account\n", { status: 200 });
        }
        return jsonResponse(sandboxRecord({ id }));
      });
      runnerSpies.get.mockReset().mockRejectedValue(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);
      const content = await sandbox!.filesystem.readFile("/tmp/test.txt");

      expect(content).toBe("hello from account\n");
      // Learned account ownership on the first 421, then skipped the runner.
      expect(runnerSpies.get).toHaveBeenCalledTimes(1);
      expect(
        fetchMock.mock.calls.filter(([url]) =>
          String(url).includes("/fs/download?path=%2Ftmp%2Ftest.txt"),
        ),
      ).toHaveLength(1);
    });

    it("should not fall back to the account API on 421 misdirected for a sandbox recorded as regional", async () => {
      const id = "b1000000-0000-0000-0000-00000000000a";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id }),
      });
      runnerSpies.exec.mockRejectedValue(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create();
      await expect(sandbox.runCommand("echo ok")).rejects.toThrow(/421 misdirected/);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(0);
    });

    it("should reattach a regional sandbox via client.get when the account API returns 404", async () => {
      const id = "31000000-0000-0000-0000-00000000000b";
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );
      runnerSpies.get.mockResolvedValue({
        instance_id: id,
        state: "ready",
        backend: "firecracker",
      });
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "from-regional\n",
        stderr: "",
        exit_code: 0,
      });
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);
      expect(sandbox).not.toBeNull();
      expect(sandbox!.sandboxId).toBe(id);

      const info = await sandbox!.getInfo();
      expect(info.status).toBe("running");

      const result = await sandbox!.runCommand("echo ok");
      expect(result.stdout).toBe("from-regional\n");
      expect(runnerSpies.exec).toHaveBeenCalledTimes(1);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(0);
    });

    it("should return null from getById when both the account API and regional runner report not owned", async () => {
      const id = "31000000-0000-0000-0000-00000000000c";
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );
      runnerSpies.get.mockReset().mockRejectedValue(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);

      expect(sandbox).toBeNull();
      expect(runnerSpies.get).toHaveBeenCalledWith(id);
    });

    it("should treat 421 misdirected on regional destroy as already gone", async () => {
      const id = "31000000-0000-0000-0000-00000000000d";
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );
      runnerSpies.destroySandbox.mockRejectedValueOnce(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.destroy(id)).resolves.toBeUndefined();
      expect(runnerSpies.destroySandbox).toHaveBeenCalledWith(id);
    });

    it("should not treat 421 misdirected on destroy as gone for a sandbox recorded as regional", async () => {
      const id = "31000000-0000-0000-0000-00000000000e";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id }),
      });
      runnerSpies.destroySandbox.mockRejectedValueOnce(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.create();

      await expect(provider.sandbox.destroy(id)).rejects.toThrow(
        "421 misdirected",
      );
    });

    it("should rethrow transient runner errors from getById instead of reporting null", async () => {
      const id = "31000000-0000-0000-0000-00000000000f";
      fetchMock.mockResolvedValue(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );
      runnerSpies.get.mockReset().mockRejectedValue(
        Object.assign(new Error("runner request failed with 429 rate_limited"), {
          status: 429,
          code: "rate_limited",
        }),
      );
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.sandbox.getById(id)).rejects.toThrow(
        "429 rate_limited",
      );
    });

    it("should not route a custom baseUrl getById to the public regional runner via a cached regional entry", async () => {
      const id = "31000000-0000-0000-0000-000000000010";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id }),
      });
      await miosa({ apiKey: API_KEY }).sandbox.create();

      fetchMock.mockImplementation(async () => jsonResponse(sandboxRecord({ id })));
      const privateProvider = miosa({
        apiKey: "msk_private_key_123",
        baseUrl: "https://private.miosa.internal",
      });
      const found = await privateProvider.sandbox.getById(id);

      expect(found?.sandboxId).toBe(id);
      const info = await found!.getInfo();
      expect(info.status).toBe("running");
      expect(runnerSpies.get).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        `https://private.miosa.internal/sandboxes/${id}`,
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("should not probe the regional runner in getInfo when an account-API sandbox is destroyed", async () => {
      const id = "b1000000-0000-0000-0000-000000000011";
      let destroyed = false;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/exec")) {
          return jsonResponse({
            data: { stdout: "ok\n", stderr: "", exit_code: 0 },
          });
        }
        if (url.includes("/fs/download")) {
          return jsonResponse({ error: { code: "NOT_FOUND" } }, 404);
        }
        return destroyed
          ? jsonResponse({ error: { code: "NOT_FOUND" } }, 404)
          : jsonResponse(sandboxRecord({ id }));
      });
      runnerSpies.get.mockReset().mockRejectedValueOnce(misdirected());
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(id);
      await sandbox!.runCommand("echo ok");
      destroyed = true;
      runnerSpies.get.mockReset().mockRejectedValue(new Error("connect failed"));

      const info = await sandbox!.getInfo();
      expect(info.status).toBe("stopped");
      expect(runnerSpies.get).not.toHaveBeenCalled();
    });
  });

  describe("snapshots on regional sandboxes", () => {
    it("should encode and decode stateless runner snapshot IDs safely", () => {
      const srcId = "41b2c3d4-0000-0000-0000-000000000001";
      const ckptId = "ckpt_9876543210-abcd";
      const encoded = encodeRunnerSnapshotId("4", srcId, ckptId);

      expect(encoded).toBe(`rcp:4:${srcId}:${ckptId}`);
      expect(encoded).not.toBe(srcId);
      expect(encodeURIComponent(encoded)).not.toContain("%20");
      expect(JSON.parse(JSON.stringify({ id: encoded }))).toEqual({
        id: encoded,
      });
      expect(parseRunnerSnapshotId(encoded)).toEqual({
        tag: "4",
        sandboxId: srcId,
        checkpointId: ckptId,
      });

      // Account-API and malformed IDs do not parse as runner snapshots.
      expect(parseRunnerSnapshotId("snap-soma-1")).toBeUndefined();
      expect(parseRunnerSnapshotId("rcp:4:only-two")).toBeUndefined();
      expect(parseRunnerSnapshotId("rcp:4:a:b:extra")).toBeUndefined();
      expect(parseRunnerSnapshotId("rcp:BAD_TAG!:a:b")).toBeUndefined();
      expect(parseRunnerSnapshotId("rcp:4:bad/id:ckpt")).toBeUndefined();
    });

    it("should checkpoint, fork from a fresh instance, and delete on the regional runner", async () => {
      const srcId = "41b2c3d4-0000-0000-0000-000000000099";
      const forkId = "41b2c3d4-0000-0000-0000-000000000100";
      const ckptId = "ckpt-fast-01";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: srcId,
        runnerUrl: "https://4.run-us.miosa.ai",
        data: sandboxRecord({ id: srcId, state: "running" }),
      });
      runnerSpies.checkpoint.mockResolvedValueOnce({
        instance_id: srcId,
        checkpoint_id: ckptId,
      });
      runnerSpies.fork.mockResolvedValueOnce({
        id: forkId,
        sandbox_id: forkId,
        runnerUrl: "https://4.run-us.miosa.ai",
        state: "ready",
        data: { id: forkId, state: "ready" },
      });
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "restored\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.deleteCheckpoint.mockResolvedValueOnce({
        deleted: true,
        checkpoint_id: ckptId,
      });

      const provider1 = miosa({ apiKey: API_KEY });
      const source = await provider1.sandbox.create();
      const snap = await provider1.snapshot!.create(source.sandboxId, {
        name: "before-mutation",
      });

      // Runner checkpoint endpoint must NOT receive `comment`.
      expect(runnerSpies.checkpoint).toHaveBeenCalledTimes(1);
      expect(runnerSpies.checkpoint).toHaveBeenCalledWith(srcId);
      expect(snap.id).toBe(`rcp:4:${srcId}:${ckptId}`);
      expect(snap.id).not.toBe(srcId);
      expect(snap.status).toBe("ready");
      expect(fetchMock).not.toHaveBeenCalled();

      // Fresh provider instance decodes the snapshot ID statelessly and forks.
      const provider2 = miosa({ apiKey: API_KEY });
      const restored = await provider2.sandbox.create({ snapshotId: snap.id });
      expect(restored.sandboxId).toBe(forkId);
      expect(runnerSpies.fork).toHaveBeenCalledWith(srcId, {
        checkpointId: ckptId,
      });
      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);

      // Forked handle is immediately ready - first exec skips GET polling.
      const cmd = await restored.runCommand("echo restored");
      expect(cmd.stdout).toBe("restored\n");
      expect(runnerSpies.get).not.toHaveBeenCalled();

      // Delete routes straight to runner.deleteCheckpoint with owning sandbox + tag.
      await provider2.snapshot!.delete(snap.id);
      expect(runnerSpies.deleteCheckpoint).toHaveBeenCalledWith(ckptId, {
        sandboxId: srcId,
        tag: "4",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should treat 404 from runner deleteCheckpoint as idempotent success", async () => {
      const snapId = encodeRunnerSnapshotId(
        "4",
        "41b2c3d4-0000-0000-0000-000000000088",
        "ckpt-gone",
      );
      runnerSpies.deleteCheckpoint.mockRejectedValueOnce(
        Object.assign(new Error("not found"), { status: 404, code: "NOT_FOUND" }),
      );
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.snapshot!.delete(snapId)).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should rethrow route-unsupported 404 errors from runner deleteCheckpoint instead of treating them as deleted", async () => {
      const snapId = encodeRunnerSnapshotId(
        "4",
        "41b2c3d4-0000-0000-0000-000000000089",
        "ckpt-still-there",
      );
      runnerSpies.deleteCheckpoint.mockRejectedValueOnce(
        Object.assign(new Error("runner route DELETE /checkpoints is not supported"), {
          name: "RunnerRouteUnsupportedError",
          status: 404,
          code: "not_found",
          isRouteUnsupported: true,
        }),
      );
      const provider = miosa({ apiKey: API_KEY });

      await expect(provider.snapshot!.delete(snapId)).rejects.toThrow(
        "not supported",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should never invoke the regional runner for rcp: restore/delete when custom baseUrl or runnerMode: false is configured", async () => {
      const snapId = encodeRunnerSnapshotId(
        "4",
        "41b2c3d4-0000-0000-0000-000000000090",
        "ckpt-private",
      );
      const restoredRecord = sandboxRecord({
        id: "b1000000-0000-0000-0000-000000000044",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(restoredRecord, 201))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(jsonResponse(restoredRecord, 201))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      // Custom control plane must never send its key to MIOSA's public runner.
      const privateProvider = miosa({
        apiKey: "msk_private_key_12345",
        baseUrl: "https://private.miosa.internal",
      });
      const r1 = await privateProvider.sandbox.create({ snapshotId: snapId });
      expect(r1.sandboxId).toBe(restoredRecord.id);
      await privateProvider.snapshot!.delete(snapId);

      // runnerMode: false must also stay strictly on the account API.
      const optOutProvider = miosa({ apiKey: API_KEY, runnerMode: false });
      const r2 = await optOutProvider.sandbox.create({ snapshotId: snapId });
      expect(r2.sandboxId).toBe(restoredRecord.id);
      await optOutProvider.snapshot!.delete(snapId);

      expect(runnerSpies.constructed).toHaveLength(0);
      expect(runnerSpies.fork).not.toHaveBeenCalled();
      expect(runnerSpies.deleteCheckpoint).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        "https://private.miosa.internal/sandboxes",
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        `https://private.miosa.internal/snapshots/${encodeURIComponent(snapId)}`,
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("should never send a custom baseUrl provider's key to the public runner for snapshot.create, pause, or resume even when another provider recorded the ID as regional", async () => {
      const sharedId = "41b2c3d4-0000-0000-0000-000000000095";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sharedId,
        runnerUrl: "https://4.run-us.miosa.ai",
        data: sandboxRecord({ id: sharedId, state: "running" }),
      });

      // Public provider records `sharedId` as regional in the process-wide map.
      const publicProvider = miosa({ apiKey: API_KEY });
      await publicProvider.sandbox.create();
      const constructedBefore = runnerSpies.constructed.length;

      // Custom control-plane provider with its own key must never call the
      // public regional runner for snapshot.create, pause, or resume.
      const privateKey = "msk_private_plane_key_99999";
      const privateProvider = miosa({
        apiKey: privateKey,
        baseUrl: "https://private.miosa.internal",
      });
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/snapshots")) {
          return jsonResponse(
            {
              data: {
                id: "snap-private-1",
                sandbox_id: sharedId,
                status: "ready",
                created_at: "2026-12-31T00:00:00Z",
              },
            },
            201,
          );
        }
        if (url.endsWith("/pause")) {
          return jsonResponse({ data: { id: sharedId, state: "paused" } });
        }
        if (url.endsWith("/resume")) {
          return jsonResponse({ data: { id: sharedId, state: "running" } });
        }
        return jsonResponse(sandboxRecord({ id: sharedId }));
      });

      const snap = await privateProvider.snapshot!.create(sharedId, {
        name: "private-snap",
      });
      expect(snap.id).toBe("snap-private-1");

      const found = await privateProvider.sandbox.getById(sharedId);
      expect(found?.sandboxId).toBe(sharedId);
      await found!.pause!();
      await found!.resume!();

      expect(runnerSpies.constructed).toHaveLength(constructedBefore);
      expect(
        runnerSpies.constructed.some((c) => c.apiKey === privateKey),
      ).toBe(false);
      expect(runnerSpies.checkpoint).not.toHaveBeenCalled();
      expect(runnerSpies.pause).not.toHaveBeenCalled();
      expect(runnerSpies.resume).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        `https://private.miosa.internal/sandboxes/${sharedId}/snapshots`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        `https://private.miosa.internal/sandboxes/${sharedId}/pause`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        `https://private.miosa.internal/sandboxes/${sharedId}/resume`,
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("should reject unsupported fork overrides and forward image without echoing unapplied fields on runner snapshot restore", async () => {
      const srcId = "41b2c3d4-0000-0000-0000-000000000091";
      const forkId = "41b2c3d4-0000-0000-0000-000000000092";
      const snapId = encodeRunnerSnapshotId("4", srcId, "ckpt-opts");
      const provider = miosa({ apiKey: API_KEY });

      await expect(
        provider.sandbox.create({
          snapshotId: snapId,
          envs: { FOO: "bar" },
          timeout: 60_000,
          name: "custom",
        }),
      ).rejects.toThrow(/runner snapshot restore does not support.*envs.*name.*timeout/);
      expect(runnerSpies.fork).not.toHaveBeenCalled();

      runnerSpies.fork.mockResolvedValueOnce({
        id: forkId,
        sandbox_id: forkId,
        runnerUrl: "https://4.run-us.miosa.ai",
        state: "ready",
        receipt: {
          effective_shape: {
            vcpu_count: { state: "observed", value: 2 },
            memory_mib: { state: "observed", value: 4096 },
          },
        },
        data: { id: forkId, state: "ready" },
      });

      const restored = await provider.sandbox.create({
        snapshotId: snapId,
        image: "ubuntu:24.04",
      });
      expect(runnerSpies.fork).toHaveBeenCalledWith(srcId, {
        checkpointId: "ckpt-opts",
        image: "ubuntu:24.04",
      });
      const rec = restored.getInstance().record;
      expect(rec.name).toBeNull();
      expect(rec.metadata).toBeNull();
      expect(rec.timeout_sec).toBeNull();
      expect(rec.cpu_count).toBe(2);
      expect(rec.memory_mb).toBe(4096);
    });

    it("should still route non-runner snapshotId restores and deletes to the account API", async () => {
      const restoredRecord = sandboxRecord({
        id: "b1000000-0000-0000-0000-000000000033",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(restoredRecord, 201))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      const provider = miosa({ apiKey: API_KEY });
      const restored = await provider.sandbox.create({
        snapshotId: "snap-account-1",
      });
      expect(restored.sandboxId).toBe(restoredRecord.id);
      expect(runnerSpies.fork).not.toHaveBeenCalled();

      await provider.snapshot!.delete("snap-account-1");
      expect(runnerSpies.deleteCheckpoint).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        `${DEFAULT_BASE_URL}/snapshots/snap-account-1`,
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("should surface regional guidance without calling account API when runner checkpoint route is unsupported", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      runnerSpies.checkpoint.mockRejectedValueOnce(
        Object.assign(new Error("runner route POST /checkpoints is not supported"), {
          name: "RunnerRouteUnsupportedError",
          status: 405,
          isRouteUnsupported: true,
        }),
      );
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      await expect(
        provider.snapshot!.create(sandbox.sandboxId, { name: "s" }),
      ).rejects.toThrow("runnerMode: false");

      expect(
        fetchMock.mock.calls.filter(([url]) =>
          String(url).includes("/snapshots"),
        ),
      ).toHaveLength(0);
    });

    it("should refuse snapshot.list for a regional sandbox", async () => {
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sandboxRecord().id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord(),
      });
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      await expect(
        provider.snapshot!.list({ sandboxId: sandbox.sandboxId }),
      ).rejects.toThrow("runnerMode: false");
    });

    it("should fall back to account API on runner 404 for an unrecorded id and keep 404 status with regional guidance", async () => {
      // A handle whose origin this process never recorded tries the runner
      // first, falls back to the account API on 404, and preserves NOT_FOUND
      // with regional guidance when neither endpoint owns it.
      const id = "b1000000-0000-0000-0000-000000000020";
      runnerSpies.checkpoint.mockRejectedValueOnce(
        Object.assign(new Error("not found"), { status: 404, code: "NOT_FOUND" }),
      );
      fetchMock.mockImplementation(async (url: string) =>
        url.includes("/snapshots")
          ? jsonResponse({ error: { code: "NOT_FOUND" } }, 404)
          : jsonResponse(sandboxRecord({ id })),
      );
      const provider = miosa({ apiKey: API_KEY });

      const error = await provider
        .snapshot!.create(id, { name: "s" })
        .catch((e) => e);
      expect(error.message).toContain("runnerMode: false");
      expect(error.status).toBe(404);
      expect(error.code).toBe("NOT_FOUND");
    });
  });

  describe("runner fast-path optimizations and lifecycle", () => {
    it("should skip GET readiness polling after create_and_wait and clear cache on destroy", async () => {
      const id = "31000000-0000-0000-0000-000000000101";
      runnerSpies.exec.mockResolvedValue({
        stdout: "fast\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });
      runnerSpies.destroySandbox.mockResolvedValueOnce({});

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();
      const first = await sandbox.runCommand("echo fast");

      expect(first.stdout).toBe("fast\n");
      expect(runnerSpies.get).not.toHaveBeenCalled();
      expect(runnerSpies.exec).toHaveBeenCalledTimes(1);
      expect(runnerSpies.execStream).not.toHaveBeenCalled();

      await provider.sandbox.destroy(id);

      // After destroy clears the cache, a fresh handle for the same id polls readiness.
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "starting" }),
      });
      const recreated = await provider.sandbox.create();
      await recreated.runCommand("echo again");
      expect(runnerSpies.get).toHaveBeenCalledTimes(1);
    });

    it("should expire cached readiness after TTL so out-of-band stops fail fast on GET", async () => {
      const id = "31000000-0000-0000-0000-000000000110";
      runnerSpies.exec.mockResolvedValue({
        stdout: "still-running\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });

      vi.useFakeTimers();
      try {
        const provider = miosa({ apiKey: API_KEY });
        const sandbox = await provider.sandbox.create();

        // Within the 5s TTL window, exec skips GET readiness polling.
        await vi.advanceTimersByTimeAsync(2_000);
        const first = await sandbox.runCommand("echo ok");
        expect(first.stdout).toBe("still-running\n");
        expect(runnerSpies.get).not.toHaveBeenCalled();

        // After idle expiry past TTL, an out-of-band stop is caught on GET
        // instead of sending exec straight at a stopped sandbox.
        await vi.advanceTimersByTimeAsync(5_001);
        runnerSpies.get.mockReset().mockResolvedValueOnce({ state: "stopped" });
        await expect(sandbox.runCommand("echo after-stop")).rejects.toThrow(
          /is stopped - not running the command/,
        );
        expect(runnerSpies.get).toHaveBeenCalledTimes(1);
        expect(runnerSpies.exec).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should poll launching sandboxes with fast exponential backoff (25ms -> 50ms -> 100ms -> 250ms, cap 500ms)", async () => {
      const id = "31000000-0000-0000-0000-000000000102";
      runnerSpies.exec.mockResolvedValue({
        stdout: "ready\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "starting" }),
      });
      runnerSpies.get
        .mockReset()
        .mockResolvedValueOnce({ state: "launching" })
        .mockResolvedValueOnce({ state: "launching" })
        .mockResolvedValueOnce({ state: "launching" })
        .mockResolvedValueOnce({ state: "launching" })
        .mockResolvedValueOnce({ state: "launching" })
        .mockResolvedValueOnce({ state: "ready" });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      vi.useFakeTimers();
      try {
        const cmd = sandbox.runCommand("echo ready");
        await vi.advanceTimersByTimeAsync(25 + 50 + 100 + 250 + 500);
        const result = await cmd;
        expect(result.stdout).toBe("ready\n");
        expect(runnerSpies.get).toHaveBeenCalledTimes(6);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should pass timeout and timeoutMs to buffered client.exec without dialing execStream", async () => {
      const id = "31000000-0000-0000-0000-000000000103";
      runnerSpies.exec.mockResolvedValue({
        data: { stdout: "long-ok\n", stderr: "", exit_code: 0 },
      });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      const longResult = await sandbox.runCommand("make build", {
        cwd: "/workspace",
        timeout: 120_000,
      });
      expect(longResult.stdout).toBe("long-ok\n");
      expect(runnerSpies.exec).toHaveBeenCalledWith(id, "make build", {
        cwd: "/workspace",
        timeout: 120,
        timeoutMs: 240_000,
      });
      expect(runnerSpies.execStream).not.toHaveBeenCalled();

      // Default (omitted) timeout still passes 150s transport deadline slack.
      await sandbox.runCommand("echo default-timeout");
      expect(runnerSpies.exec).toHaveBeenLastCalledWith(
        id,
        "echo default-timeout",
        { timeoutMs: 150_000 },
      );
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
    });

    it("should wire fs.exists directly to client.filesystem.exists on runner sandboxes", async () => {
      const id = "31000000-0000-0000-0000-000000000105";
      runnerSpies.fsExists
        .mockResolvedValueOnce({ exists: true })
        .mockResolvedValueOnce({ exists: false })
        .mockResolvedValueOnce({ refusal: "not_found" });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      expect(await sandbox.filesystem.exists("/workspace/a.txt")).toBe(true);
      expect(await sandbox.filesystem.exists("/workspace/missing.txt")).toBe(false);
      expect(await sandbox.filesystem.exists("/workspace/gone.txt")).toBe(false);
      expect(runnerSpies.fsExists).toHaveBeenCalledTimes(3);
      expect(runnerSpies.exec).not.toHaveBeenCalled();
      expect(runnerSpies.execStream).not.toHaveBeenCalled();
      expect(runnerSpies.get).not.toHaveBeenCalled();
    });

    it("should fall back to account API on 421 misdirected during runner fs.exists", async () => {
      const id = "31000000-0000-0000-0000-000000000106";
      runnerSpies.fsExists.mockRejectedValueOnce(
        Object.assign(new Error("runner request failed with 421 misdirected"), {
          status: 421,
          code: "misdirected",
        }),
      );
      runnerSpies.get.mockResolvedValue({ state: "ready" });
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/exec")) {
          return jsonResponse({ data: { stdout: "", stderr: "", exit_code: 0 } });
        }
        return jsonResponse(sandboxRecord({ id }));
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.getById(id);
      expect(await sandbox!.filesystem.exists("/workspace/file.txt")).toBe(true);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/exec")),
      ).toHaveLength(1);
    });

    it("should use runner-native pause and resume when supported and update readiness cache", async () => {
      const id = "31000000-0000-0000-0000-000000000107";
      runnerSpies.pause.mockResolvedValueOnce({ instance_id: id, state: "paused" });
      runnerSpies.resume.mockResolvedValueOnce({ instance_id: id, state: "ready" });
      runnerSpies.exec.mockResolvedValueOnce({
        stdout: "after-resume\n",
        stderr: "",
        exit_code: 0,
      });
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      await sandbox.pause!();
      expect(runnerSpies.pause).toHaveBeenCalledWith(id);
      expect(fetchMock).not.toHaveBeenCalled();

      await sandbox.resume!();
      expect(runnerSpies.resume).toHaveBeenCalledWith(id);
      expect(fetchMock).not.toHaveBeenCalled();

      // Resume restored cached readiness, so exec does not poll GET.
      const res = await sandbox.runCommand("echo after-resume");
      expect(res.stdout).toBe("after-resume\n");
      expect(runnerSpies.get).not.toHaveBeenCalled();

      // getInstance() also exposes runner-native pause/resume directly.
      runnerSpies.pause.mockResolvedValueOnce({ state: "paused" });
      runnerSpies.resume.mockResolvedValueOnce({ state: "ready" });
      const handle = sandbox.getInstance() as MiosaSandboxHandle;
      expect((await handle.pause()).state).toBe("paused");
      expect((await handle.resume()).state).toBe("running");
      expect(runnerSpies.pause).toHaveBeenCalledTimes(2);
      expect(runnerSpies.resume).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall back cleanly on RunnerRouteUnsupportedError during runner pause and report regional guidance when account API 404s", async () => {
      const id = "31000000-0000-0000-0000-000000000108";
      const unsupportedErr = Object.assign(
        new Error("runner route POST /pause is not supported"),
        {
          name: "RunnerRouteUnsupportedError",
          status: 405,
          code: "method_not_allowed",
          isRouteUnsupported: true,
        },
      );
      runnerSpies.pause.mockRejectedValueOnce(unsupportedErr);
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      await expect(sandbox.pause!()).rejects.toThrow(/runnerMode: false/);
    });

    it("should clear readiness cache when a known-regional pause falls back through the account API", async () => {
      const id = "31000000-0000-0000-0000-000000000111";
      const unsupportedErr = Object.assign(
        new Error("runner route POST /pause is not supported"),
        {
          name: "RunnerRouteUnsupportedError",
          status: 405,
          code: "method_not_allowed",
          isRouteUnsupported: true,
        },
      );
      runnerSpies.pause.mockRejectedValueOnce(unsupportedErr);
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id, state: "running" }),
      });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { id, state: "paused" } }),
      );
      runnerSpies.get.mockReset().mockResolvedValueOnce({ state: "stopped" });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      await sandbox.pause!();
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/pause")),
      ).toHaveLength(1);

      // The account-API pause fallback cleared the readiness cache, so the
      // next exec polls GET instead of going straight at the paused sandbox.
      await expect(sandbox.runCommand("echo after-pause")).rejects.toThrow(
        /is stopped - not running the command/,
      );
      expect(runnerSpies.get).toHaveBeenCalledTimes(1);
      expect(runnerSpies.exec).not.toHaveBeenCalled();
    });

    it("should fall back to account API pause on 421 misdirected for a reattached account-API sandbox", async () => {
      const id = "31000000-0000-0000-0000-000000000109";
      runnerSpies.pause.mockRejectedValueOnce(
        Object.assign(new Error("runner request failed with 421 misdirected"), {
          status: 421,
          code: "misdirected",
        }),
      );
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/pause")) {
          return jsonResponse({ data: { id, state: "paused" } });
        }
        return jsonResponse(sandboxRecord({ id }));
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.getById(id);
      await sandbox!.pause!();

      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/pause")),
      ).toHaveLength(1);
    });
  });
});
