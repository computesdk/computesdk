import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeMiosaConnections, miosa, DEFAULT_BASE_URL } from "../index";
import type { MiosaSandboxRecord } from "../index";

const API_KEY = "msk_test_0123456789abcdef";

function sandboxRecord(
  overrides: Partial<MiosaSandboxRecord> = {},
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

function lastRequest(fetchMock: FetchMock): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error("fetch was not called");
  return { url: String(call[0]), init: (call[1] ?? {}) as RequestInit };
}

function requestBody(fetchMock: FetchMock): Record<string, unknown> {
  const { init } = lastRequest(fetchMock);
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("miosa provider", () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    // This file exercises the account API. Sandbox operations default to the
    // regional endpoint, so opt the whole file out of it; that transport has
    // its own suite in runner-transport.test.ts.
    process.env.MIOSA_RUNNER_MODE = "0";
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MIOSA_RUNNER_MODE;
  });

  describe("configuration", () => {
    it("should reject a missing API key when creating", async () => {
      const provider = miosa({});
      delete process.env.MIOSA_API_KEY;
      await expect(provider.sandbox.create()).rejects.toThrow(
        /Missing MIOSA API key/,
      );
    });

    it("should reject a non-msk key", async () => {
      const provider = miosa({ apiKey: "e2b_wrong_provider" });
      await expect(provider.sandbox.create()).rejects.toThrow(
        /start with 'msk_'/,
      );
    });

    it("should honor a custom baseUrl", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({
        apiKey: API_KEY,
        baseUrl: "https://api.acme.dev/api/v1/",
      });
      await provider.sandbox.create();
      expect(lastRequest(fetchMock).url).toBe(
        "https://api.acme.dev/api/v1/sandboxes",
      );
    });
  });

  describe("sandbox.create", () => {
    it("should POST /sandboxes and wait for command readiness", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.create({
        templateId: "node-22",
        name: "ci-run",
        envs: { FOO: "bar" },
        metadata: { job: "42" },
        timeout: 120_000,
      });

      const { url, init } = lastRequest(fetchMock);
      expect(url).toBe(`${DEFAULT_BASE_URL}/sandboxes`);
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).authorization).toBe(
        `Bearer ${API_KEY}`,
      );
      expect(requestBody(fetchMock)).toEqual({
        wait: true,
        response_format: "compact",
        persistent: false,
        timeout_sec: 120,
        template_id: "node-22",
        name: "ci-run",
        env: { FOO: "bar" },
        metadata: { job: "42" },
      });
      expect(sandbox.sandboxId).toBe("a1b2c3d4-0000-0000-0000-000000000001");
      expect(sandbox.provider).toBe("miosa");
    });

    it("declares an unbounded lifetime with the 5-minute default", () => {
      const provider = miosa({ apiKey: API_KEY });
      expect(provider.sandbox.lifetime).toMatchObject({ unbounded: true, defaultMs: 300_000 });
      expect("maxMs" in (provider.sandbox.lifetime ?? {})).toBe(false);
    });

    it("sends the 5-minute default as timeout_sec when no timeout is given", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY }).sandbox.create();
      expect(requestBody(fetchMock).timeout_sec).toBe(300);
      expect(requestBody(fetchMock).always_on).toBeUndefined();
    });

    it("rounds a sub-second timeout up to whole seconds", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY }).sandbox.create({ timeout: 90_500 });
      expect(requestBody(fetchMock).timeout_sec).toBe(91);
    });

    it("sends exactly 24 h as timeout_sec 86400", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY }).sandbox.create({ timeout: 86_400_000 });
      expect(requestBody(fetchMock).timeout_sec).toBe(86_400);
      expect(requestBody(fetchMock).always_on).toBeUndefined();
    });

    it("runs a lifetime longer than 24 h as always_on with no timeout_sec", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY }).sandbox.create({ timeout: 72 * 3_600_000 });
      const body = requestBody(fetchMock);
      expect(body.always_on).toBe(true);
      expect(body).not.toHaveProperty("timeout_sec");
    });

    it("uses always_on for a config timeout longer than 24 h", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY, timeout: 48 * 3_600_000 }).sandbox.create();
      expect(requestBody(fetchMock).always_on).toBe(true);
    });

    it("treats a config timeout of 0 as unset, not a 1 s sandbox", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY, timeout: 0 }).sandbox.create();
      expect(requestBody(fetchMock).timeout_sec).toBe(300);
    });

    it("uses always_on on the snapshot restore path too", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      await miosa({ apiKey: API_KEY }).sandbox.create({ snapshotId: "snap-1", timeout: 30 * 3_600_000 });
      expect(requestBody(fetchMock)).toMatchObject({ snapshot_id: "snap-1", always_on: true });
    });

    it("should map snapshotId to snapshot_id", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      await provider.sandbox.create({ snapshotId: "snap-123" });
      expect(requestBody(fetchMock).snapshot_id).toBe("snap-123");
    });

    it("should forward image option for OCI launches", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      await provider.sandbox.create({ image: "ubuntu:24.04" });
      expect(requestBody(fetchMock).image).toBe("ubuntu:24.04");
    });

    it("should send runtime as runtime_profile", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY, runtime: "firecracker" });
      await provider.sandbox.create();
      expect(requestBody(fetchMock).runtime_profile).toBe("standard");
    });

    it("should leave runtime_profile to MIOSA when runtime is unset", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      await provider.sandbox.create();
      expect(requestBody(fetchMock)).not.toHaveProperty("runtime_profile");
    });

    it("should pause and resume the same sandbox from the native handle", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY, runtime: "firecracker" });
      const sandbox = await provider.sandbox.create();
      const handle = sandbox.getInstance() as unknown as {
        pause(): Promise<MiosaSandboxRecord>;
        resume(): Promise<MiosaSandboxRecord>;
      };
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ id: sandbox.sandboxId, state: "paused" }),
      );
      expect((await handle.pause()).state).toBe("paused");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/pause`,
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ id: sandbox.sandboxId, state: "running" }),
      );
      expect((await handle.resume()).state).toBe("running");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/resume`,
      );
      expect(Object.keys(handle)).not.toContain("pause");
    });

    it("should send a per-create runtime option as runtime_profile", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY, runtime: "soma" });
      await provider.sandbox.create({ runtime: "firecracker" } as never);
      expect(requestBody(fetchMock).runtime_profile).toBe("standard");
    });

    it("should expose pause and resume on the instance", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      expect(provider.sandbox.pause).toEqual({
        memory: true,
        createOptions: { runtime: "firecracker" },
      });
      const sandbox = await provider.sandbox.create({ runtime: "firecracker" } as never);
      fetchMock.mockResolvedValueOnce(jsonResponse({ id: sandbox.sandboxId, state: "paused" }));
      await sandbox.pause!();
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/pause`,
      );
      fetchMock.mockResolvedValueOnce(jsonResponse({ id: sandbox.sandboxId, state: "running" }));
      await sandbox.resume!();
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/resume`,
      );
    });

    it("should surface API error codes", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "TENANT_RESOLUTION_FAILED" } }, 422),
      );
      const provider = miosa({ apiKey: API_KEY });
      await expect(provider.sandbox.create()).rejects.toThrow(
        /TENANT_RESOLUTION_FAILED/,
      );
    });
  });

  describe("sandbox.getById", () => {
    it("should GET /sandboxes/:id", async () => {
      const record = sandboxRecord();
      fetchMock.mockResolvedValueOnce(jsonResponse(record));
      const provider = miosa({ apiKey: API_KEY });

      const sandbox = await provider.sandbox.getById(record.id);
      // getById also reads the egress pointer afterwards, so the lookup is
      // the first request rather than the last.
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(url)).toBe(`${DEFAULT_BASE_URL}/sandboxes/${record.id}`);
      expect(init.method).toBe("GET");
      expect(sandbox?.sandboxId).toBe(record.id);
    });

    it("should return null on 404", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );
      const provider = miosa({ apiKey: API_KEY });
      expect(await provider.sandbox.getById("missing-id")).toBeNull();
    });
  });

  describe("sandbox.list", () => {
    it("should GET /sandboxes and unwrap data", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          data: [sandboxRecord(), sandboxRecord({ id: "other-id" })],
        }),
      );
      const provider = miosa({ apiKey: API_KEY });

      const sandboxes = await provider.sandbox.list();
      expect(lastRequest(fetchMock).url).toBe(`${DEFAULT_BASE_URL}/sandboxes`);
      expect(sandboxes).toHaveLength(2);
      expect(sandboxes[1]?.sandboxId).toBe("other-id");
    });
  });

  describe("sandbox.destroy", () => {
    it("should DELETE /sandboxes/:id", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ id: "x", state: "destroyed" }),
      );
      const provider = miosa({ apiKey: API_KEY });

      await provider.sandbox.destroy("x");
      const { url, init } = lastRequest(fetchMock);
      expect(url).toBe(`${DEFAULT_BASE_URL}/sandboxes/x`);
      expect(init.method).toBe("DELETE");
    });

    it("should treat 404 as already destroyed for a sandbox this provider created", async () => {
      // An id this process never created is also looked for on the regional
      // endpoint (see runner-transport.test.ts); one it created on the account
      // API is known to live only there.
      fetchMock
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201))
        .mockResolvedValueOnce(
          jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
        );
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();
      await expect(
        provider.sandbox.destroy(sandbox.sandboxId),
      ).resolves.toBeUndefined();
    });
  });

  describe("runCommand", () => {
    async function createSandbox() {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      return provider.sandbox.create();
    }

    it("should POST /sandboxes/:id/exec with command, cwd, env, and timeout in seconds", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { stdout: "hello\n", stderr: "", exit_code: 0 } }),
      );

      const result = await sandbox.runCommand("echo hello", {
        cwd: "/workspace",
        env: { NODE_ENV: "test" },
        timeout: 30_000,
      });

      const { url } = lastRequest(fetchMock);
      expect(url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/exec`,
      );
      expect(requestBody(fetchMock)).toEqual({
        command: "echo hello",
        wait: true,
        wait_timeout_ms: 30_000,
        cwd: "/workspace",
        env: { NODE_ENV: "test" },
        timeout: 30,
      });
      expect(result.stdout).toBe("hello\n");
      expect(result.exitCode).toBe(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("should wrap background commands in nohup", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { stdout: "", stderr: "", exit_code: 0 } }),
      );

      await sandbox.runCommand("sleep 100", { background: true });
      expect(requestBody(fetchMock).command).toBe(
        "nohup sleep 100 > /dev/null 2>&1 &",
      );
      expect(requestBody(fetchMock).wait).toBe(true);
      expect(requestBody(fetchMock).wait_timeout_ms).toBe(120_000);
    });

    it("should throw an API failure with the original error on cause", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "SANDBOX_NOT_RUNNING" } }, 409),
      );

      const error = await sandbox.runCommand("echo hi").then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/MIOSA runCommand failed: .*SANDBOX_NOT_RUNNING/);
      expect((error as Error & { cause?: unknown }).cause).toBeDefined();
    });

    it("should send a command again when MIOSA refuses it because another command is running", async () => {
      // The account API's form of the refusal runner-transport.test.ts
      // covers: it comes back before the command starts, so the command can
      // go again once the other one ends.
      const sandbox = await createSandbox();
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                message:
                  "another command is executing in this sandbox; retry shortly",
              },
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({ data: { stdout: "hello\n", stderr: "", exit_code: 0 } }),
        );

      const result = await sandbox.runCommand("echo hello");

      expect(result).toMatchObject({ stdout: "hello\n", exitCode: 0 });
      const execs = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith(`/sandboxes/${sandbox.sandboxId}/exec`),
      );
      expect(execs).toHaveLength(2);
    });

    it("should still return a nonzero command exit as a result", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { stdout: "", stderr: "nope", exit_code: 3 } }),
      );

      const result = await sandbox.runCommand("exit 3");
      expect(result).toMatchObject({ exitCode: 3, stderr: "nope" });
    });
  });

  describe("getInfo", () => {
    it("should map the refetched sandbox record to SandboxInfo", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord()));
      const info = await sandbox.getInfo();

      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}`,
      );
      expect(lastRequest(fetchMock).init.method).toBe("GET");
      expect(info).toMatchObject({
        id: sandbox.sandboxId,
        provider: "miosa",
        status: "running",
        timeout: 300_000,
      });
      expect(info.metadata?.previewUrl).toBe("https://a1b2c3d4.miosa.ai");
    });

    it("reports timeout 0 for an always_on sandbox", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const sandbox = await miosa({ apiKey: API_KEY }).sandbox.create({ timeout: 72 * 3_600_000 });
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord({ timeout_sec: null, always_on: true })));
      expect((await sandbox.getInfo()).timeout).toBe(0);
    });

    it("should report live state rather than the cached create record", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      // The sandbox stopped after create; the cached record still says running.
      fetchMock.mockResolvedValueOnce(
        jsonResponse(sandboxRecord({ state: "stopped" })),
      );

      const info = await sandbox.getInfo();
      expect(info.status).toBe("stopped");
    });

    it("should report a destroyed sandbox as stopped", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "NOT_FOUND" } }, 404),
      );

      const info = await sandbox.getInfo();
      expect(info.status).toBe("stopped");
      expect(info.id).toBe(sandbox.sandboxId);
    });

    it("should tolerate a compact record missing state and created_at", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      const partial = sandboxRecord();
      delete (partial as Partial<MiosaSandboxRecord>).state;
      delete (partial as Partial<MiosaSandboxRecord>).created_at;
      fetchMock.mockResolvedValueOnce(jsonResponse(partial));

      const info = await sandbox.getInfo();
      expect(info.status).toBe("stopped");
      expect(Number.isNaN(info.createdAt.getTime())).toBe(false);
    });
  });

  describe("connection pooling", () => {
    it("should expose a disposal hook that is safe to call with no pool", () => {
      expect(() => closeMiosaConnections()).not.toThrow();
    });
  });

  describe("getUrl", () => {
    it("should POST /sandboxes/:id/expose and return the server-resolved URL", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();

      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          url: "https://3000-a1b2c3d4.miosa.ai",
          preview_id: "p1",
          ready: true,
        }),
      );
      const url = await sandbox.getUrl({ port: 3000 });

      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/expose`,
      );
      expect(requestBody(fetchMock)).toEqual({ port: 3000 });
      expect(url).toBe("https://3000-a1b2c3d4.miosa.ai");
    });
  });

  describe("filesystem", () => {
    async function createSandbox() {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });
      return provider.sandbox.create();
    }

    it("readFile should stream GET /fs/download with encoded path", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        new Response("data", {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      );

      const content = await sandbox.filesystem.readFile("/a b.txt");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/download?path=${encodeURIComponent("/a b.txt")}`,
      );
      expect(content).toBe("data");
    });

    it("readFile should fall back to GET /fs/read on 404/405 from older control planes", async () => {
      const sandbox = await createSandbox();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
        .mockResolvedValueOnce(
          jsonResponse({ path: "/legacy.txt", content: "from-legacy" }),
        );

      const content = await sandbox.filesystem.readFile("/legacy.txt");
      expect(content).toBe("from-legacy");
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.slice(-2)).toEqual([
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/download?path=%2Flegacy.txt`,
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/read?path=%2Flegacy.txt`,
      ]);
    });

    it("readFile should parse structured JSON error code and message from /fs/download failures", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "PERMISSION_DENIED", message: "cannot read /etc/shadow" } },
          403,
        ),
      );

      const err = (await sandbox.filesystem
        .readFile("/etc/shadow")
        .catch((e: unknown) => e)) as Error & { status?: number; code?: string };
      expect(err.name).toBe("MiosaApiError");
      expect(err.status).toBe(403);
      expect(err.code).toBe("PERMISSION_DENIED");
      expect(err.message).toContain("cannot read /etc/shadow");
    });

    it("readFile should recover via HTTP/1.1 fetch with manual redirects when /fs/download resets with ERR_HTTP2_STREAM_ERROR", async () => {
      const sandbox = await createSandbox();
      fetchMock
        .mockRejectedValueOnce(
          Object.assign(
            new Error("Stream closed with error code NGHTTP2_INTERNAL_ERROR"),
            { code: "ERR_HTTP2_STREAM_ERROR" },
          ),
        )
        .mockResolvedValueOnce(
          new Response("recovered-16m-payload", {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          }),
        );

      const content = await sandbox.filesystem.readFile("/workspace/large.bin");
      expect(content).toBe("recovered-16m-payload");

      const downloadCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("/fs/download"),
      );
      expect(downloadCalls).toHaveLength(2);
      const fallbackInit = downloadCalls[1]?.[1] as RequestInit;
      expect(fallbackInit.redirect).toBe("manual");
      expect(fallbackInit.method).toBe("GET");
    });

    it("readFile should preserve 307 host-transfer redirects after ERR_HTTP2_STREAM_ERROR fallback without leaking Bearer auth", async () => {
      const sandbox = await createSandbox();
      fetchMock
        .mockRejectedValueOnce(
          Object.assign(
            new Error("Session closed with error code NGHTTP2_INTERNAL_ERROR"),
            { code: "ERR_HTTP2_SESSION_ERROR" },
          ),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 307,
            headers: { location: "https://host-edge.miosa.ai/dl?sig=abc" },
          }),
        )
        .mockResolvedValueOnce(
          new Response("from-host-edge", { status: 200 }),
        );

      const content = await sandbox.filesystem.readFile("/workspace/edge.bin");
      expect(content).toBe("from-host-edge");
      const [redirUrl, redirInit] = fetchMock.mock.calls.at(-1) as [
        string,
        RequestInit,
      ];
      expect(redirUrl).toBe("https://host-edge.miosa.ai/dl?sig=abc");
      expect(redirInit.headers).toBeUndefined();
    });

    it("readFile and getById should fail fast on fresh account-API sandboxes when /fs/download returns a definitive file-not-found 404", async () => {
      const freshRecord = sandboxRecord({
        created_at: new Date().toISOString(),
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(freshRecord, 201))
        .mockResolvedValueOnce(jsonResponse(freshRecord, 200))
        .mockResolvedValueOnce(
          jsonResponse(
            { error: "file not found", code: "NOT_FOUND", retryable: false },
            404,
          ),
        );

      const provider = miosa({ apiKey: API_KEY, runnerMode: false });
      const created = await provider.sandbox.create();
      const reattached = await provider.sandbox.getById(created.sandboxId);

      expect(reattached?.sandboxId).toBe(freshRecord.id);
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.filter((u) => u.includes("/fs/download"))).toHaveLength(1);
      expect(urls.filter((u) => u.includes("/fs/read"))).toHaveLength(0);
      expect(urls.filter((u) => u.endsWith("/exec"))).toHaveLength(0);
    });

    it("destroy should retry HTTP 429 on account API honoring Retry-After", async () => {
      const sandbox = await createSandbox();
      const attemptTimes: number[] = [];
      fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          attemptTimes.push(Date.now());
          if (attemptTimes.length === 1) {
            return new Response(
              JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }),
              {
                status: 429,
                headers: {
                  "content-type": "application/json",
                  "retry-after": "0.2",
                },
              },
            );
          }
          return jsonResponse({ data: { id: sandbox.sandboxId, state: "destroyed" } });
        }
        return jsonResponse(sandboxRecord());
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const destroying = sandbox.destroy();
        await vi.advanceTimersByTimeAsync(200);
        await destroying;
      } finally {
        vi.useRealTimers();
      }

      expect(attemptTimes).toHaveLength(2);
      expect(attemptTimes[1]! - attemptTimes[0]!).toBe(200);
    });

    it("writeFile should POST /fs/write for small payloads (<=1 MiB)", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }, 201));

      await sandbox.filesystem.writeFile("/workspace/app.js", "console.log(1)");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/write`,
      );
      expect(requestBody(fetchMock)).toEqual({
        path: "/workspace/app.js",
        content: "console.log(1)",
      });
    });

    it("writeFile should stream multipart POST /fs/upload for large payloads (>1 MiB)", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }, 201));

      const bigPayload = "x".repeat(1024 * 1024 + 16);
      await sandbox.filesystem.writeFile("/workspace/big.bin", bigPayload);
      const req = lastRequest(fetchMock);
      expect(req.url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/upload`,
      );
      expect(req.init.method).toBe("POST");
      expect(req.init.body).toBeInstanceOf(FormData);
    });

    it("writeFile should fall back to POST /fs/write when /fs/upload answers 404/405", async () => {
      const sandbox = await createSandbox();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
        .mockResolvedValueOnce(jsonResponse({ success: true }, 201));

      const bigPayload = "y".repeat(1024 * 1024 + 16);
      await sandbox.filesystem.writeFile("/workspace/big.bin", bigPayload);
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.slice(-2)).toEqual([
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/upload`,
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/write`,
      ]);
    });

    it("writeFile should parse structured JSON error code and message from /fs/upload failures", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "PAYLOAD_TOO_LARGE", message: "exceeds limit" } },
          413,
        ),
      );

      const bigPayload = "z".repeat(1024 * 1024 + 16);
      const err = (await sandbox.filesystem
        .writeFile("/workspace/big.bin", bigPayload)
        .catch((e: unknown) => e)) as Error & { status?: number; code?: string };
      expect(err.name).toBe("MiosaApiError");
      expect(err.status).toBe(413);
      expect(err.code).toBe("PAYLOAD_TOO_LARGE");
      expect(err.message).toContain("exceeds limit");
    });

    it("mkdir should POST /fs/mkdir with recursive=true", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }, 201));

      await sandbox.filesystem.mkdir("/workspace/deep/dir");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs/mkdir`,
      );
      expect(requestBody(fetchMock)).toEqual({
        path: "/workspace/deep/dir",
        recursive: true,
      });
    });

    it("mkdir should wait out a fresh sandbox's boot via exec's readiness wait", async () => {
      // The control plane's create returns before the VM finishes booting and
      // fs routes 404 until it attaches; exec's `wait` is the readiness wait.
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          sandboxRecord({ created_at: new Date().toISOString() }),
          201,
        ),
      );
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
        .mockResolvedValueOnce(jsonResponse({ exit_code: 0 }))
        .mockResolvedValueOnce(jsonResponse({ data: {} }, 201));

      await sandbox.filesystem.mkdir("/workspace/deep/dir");
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.filter((u) => u.endsWith("/exec"))).toHaveLength(1);
      expect(urls.filter((u) => u.includes("/fs/mkdir"))).toHaveLength(2);
    });

    it("mkdir should surface a missing path within the attach grace on a fresh sandbox", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          sandboxRecord({ created_at: new Date().toISOString() }),
          201,
        ),
      );
      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.sandbox.create();
      fetchMock.mockImplementation(async (url: string) =>
        String(url).endsWith("/exec")
          ? jsonResponse({ exit_code: 0 })
          : jsonResponse({ error: "not found" }, 404),
      );

      await expect(
        sandbox.filesystem.mkdir("/workspace/deep/dir"),
      ).rejects.toThrow("404");
    }, 15_000);

    it("mkdir should surface a 404 at once for a long-lived sandbox", async () => {
      // sandboxRecord's created_at is months old, so a 404 means the sandbox
      // is genuinely missing - no boot window to wait out.
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "nope" }, 404));

      await expect(
        sandbox.filesystem.mkdir("/workspace/deep/dir"),
      ).rejects.toThrow("404");
      const mkdirCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("/fs/mkdir"),
      );
      expect(mkdirCalls).toHaveLength(1);
    });

    it("readdir should GET /fs and map file entries", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          path: "/workspace",
          files: [
            {
              name: "src",
              type: "directory",
              size_bytes: 0,
              modified_at: "2026-07-11T00:00:00Z",
            },
            {
              name: "app.js",
              type: "file",
              size_bytes: 42,
              modified_at: "2026-07-11T01:00:00Z",
            },
          ],
        }),
      );

      const entries = await sandbox.filesystem.readdir("/workspace");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs?path=%2Fworkspace`,
      );
      expect(entries).toEqual([
        {
          name: "src",
          type: "directory",
          size: 0,
          modified: new Date("2026-07-11T00:00:00Z"),
        },
        {
          name: "app.js",
          type: "file",
          size: 42,
          modified: new Date("2026-07-11T01:00:00Z"),
        },
      ]);
    });

    it("exists should compose from exec test -e and read the exit code", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { stdout: "", stderr: "", exit_code: 0 } }),
      );
      expect(await sandbox.filesystem.exists("/workspace/app.js")).toBe(true);
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/exec`,
      );
      expect(requestBody(fetchMock).command).toBe(
        'test -e "/workspace/app.js"',
      );

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { stdout: "", stderr: "", exit_code: 1 } }),
      );
      expect(await sandbox.filesystem.exists("/nope")).toBe(false);
    });

    it("remove should DELETE /fs with encoded path", async () => {
      const sandbox = await createSandbox();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ success: true, path: "/tmp/x" }),
      );

      await sandbox.filesystem.remove("/tmp/x");
      const { url, init } = lastRequest(fetchMock);
      expect(url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${sandbox.sandboxId}/fs?path=%2Ftmp%2Fx`,
      );
      expect(init.method).toBe("DELETE");
    });
  });

  describe("snapshots", () => {
    it("create should POST /sandboxes/:id/snapshots with the name as comment", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { data: { id: "snap-1", sandbox_id: "sb-1", status: "pending" } },
          201,
        ),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "snap-1", sandbox_id: "sb-1", status: "ready" }] }),
      );
      const provider = miosa({ apiKey: API_KEY });

      const snapshot = await provider.snapshot?.create("sb-1", {
        name: "before-upgrade",
      });
      const [createUrl, createInit] = fetchMock.mock.calls[0];
      expect(String(createUrl)).toBe(`${DEFAULT_BASE_URL}/sandboxes/sb-1/snapshots`);
      expect(JSON.parse(String((createInit as RequestInit).body))).toEqual({
        comment: "before-upgrade",
      });
      expect(snapshot?.id).toBe("snap-1");
      expect(snapshot?.status).toBe("ready");
    });

    it("create should fail when the snapshot fails while pending", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { id: "snap-2", sandbox_id: "sb-1", status: "creating" } }, 201),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "snap-2", status: "failed", error: "disk full" }] }),
      );
      const provider = miosa({ apiKey: API_KEY });
      await expect(provider.snapshot!.create("sb-1")).rejects.toThrow(/failed: disk full/);
    });

    it("should declare native SOMA rootfs snapshots without a firecracker override", () => {
      const provider = miosa({ apiKey: API_KEY });
      expect(provider.snapshot?.capabilities).toEqual({
        scope: "rootfs",
        memory: true,
        destroysSource: false,
        source: "kept",
        fork: true,
        readiness: "immediate",
        createOptions: { runnerMode: false },
      });
      expect(provider.snapshot?.capabilities?.createOptions).not.toHaveProperty(
        "runtime",
      );
    });

    it("delete should prefer account-wide DELETE /snapshots/:id", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      const provider = miosa({ apiKey: API_KEY });
      await provider.snapshot!.delete("snap-99");
      const req = lastRequest(fetchMock);
      expect(req.url).toBe(`${DEFAULT_BASE_URL}/snapshots/snap-99`);
      expect(req.init.method).toBe("DELETE");
    });

    it("delete should fall through to legacy sandbox-scoped delete when DELETE /snapshots/:id returns 404", async () => {
      const provider = miosa({ apiKey: API_KEY });
      // Seed snapshot ownership via list()
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "snap-legacy-1", sandbox_id: "sb-legacy" }] }),
      );
      await provider.snapshot!.list({ sandboxId: "sb-legacy" });

      // Older control plane 404s on account-wide DELETE /snapshots/:id, then accepts legacy route
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await provider.snapshot!.delete("snap-legacy-1");
      const calls = fetchMock.mock.calls.slice(-2).map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit | undefined)?.method,
      }));
      expect(calls).toEqual([
        { url: `${DEFAULT_BASE_URL}/snapshots/snap-legacy-1`, method: "DELETE" },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/sb-legacy/snapshots/snap-legacy-1`,
          method: "DELETE",
        },
      ]);
    });

    it("delete should reject malformed snapshot IDs before sending any request", async () => {
      const provider = miosa({ apiKey: API_KEY });
      for (const badId of [
        "",
        ".",
        "..",
        "../volumes/vol-1",
        "snap/123",
        "snap\\123",
        "snap-1?force=1",
        "snap-1#frag",
        "%2e%2e",
        "snap 1",
      ]) {
        await expect(provider.snapshot!.delete(badId)).rejects.toThrow(
          /Invalid MIOSA snapshot id/,
        );
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("list should require a sandboxId scope", async () => {
      const provider = miosa({ apiKey: API_KEY });
      await expect(provider.snapshot!.list()).rejects.toThrow(
        /scoped per sandbox/,
      );
    });

    it("list should GET /sandboxes/:id/snapshots", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "snap-1" }] }),
      );
      const provider = miosa({ apiKey: API_KEY });

      const snapshots = await provider.snapshot!.list({ sandboxId: "sb-1" });
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/sb-1/snapshots`,
      );
      expect(snapshots).toHaveLength(1);
    });
  });
});
