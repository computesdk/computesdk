import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RunnerTransport } from "@miosa/sdk";

// The SDK's real RunnerClient runs in these tests. The pooled client - built
// without a transport of its own, the one every call takes first - is wired to
// the scripted region below, so its tag routing, /healthz discovery and 421
// follows run exactly as they do in production. A client built with a
// transport of its own keeps it, so whatever the adapter sends to a runner by
// hostname reaches the stubbed `fetch`.
const wire = vi.hoisted(() => ({ region: undefined as unknown }));

vi.mock("@miosa/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@miosa/sdk")>();
  type Options = ConstructorParameters<typeof actual.RunnerClient>[0];
  return {
    ...actual,
    RunnerClient: vi
      .fn()
      .mockImplementation(
        (options: Options) =>
          new actual.RunnerClient(
            options.transport === undefined
              ? { ...options, transport: wire.region as RunnerTransport }
              : options,
          ),
      ),
  };
});

import { closeMiosaRunnerConnections, DEFAULT_BASE_URL, miosa } from "../index";

const API_KEY = "msk_test_0123456789abcdef";

// A sandbox id's first character is the tag of the runner that owns it, and
// `<tag>.run-us.miosa.ai` is that runner's own hostname: every sandbox here
// lives on the runner tagged "3".
const OWNER_AUTHORITY = "3.run-us.miosa.ai";
const OWNER_ORIGIN = `https://${OWNER_AUTHORITY}`;

type RegionCall = {
  addressIndex: number;
  authority: string;
  method: string;
  path: string;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The /exec/stream answer for a command that printed `stdout` and exited 0. */
function execStreamResponse(stdout: string): Response {
  const events = [
    { type: "stdout", line: stdout },
    { type: "exit", exit_code: 0 },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const misdirectedBody = { error: "misdirected", runner_url: OWNER_ORIGIN };

/** The account API's answer to exec for a sandbox it didn't create: 404, having run nothing. */
const accountNotFound = () => jsonResponse({ error: { code: "NOT_FOUND" } }, 404);

async function* singleChunk(text: string): AsyncIterableIterator<string> {
  yield text;
}

/**
 * The region as a process that did not create the sandbox can see it: its
 * pool holds the runners tagged "4" and "a" - the ones the region hostname
 * lists - and not the sandbox's own runner, tagged "3", which only its own
 * hostname reaches (a bootstrap address the region's DNS answer dropped from
 * the pool). Discovery maps "4" and "a" and never "3". Each runner in the
 * pool answers every request for a sandbox it does not own with `421
 * misdirected`, naming the owner (`runnerUrl`). Returns every per-sandbox
 * call the pool sent.
 */
function useRegion(runnerUrl = OWNER_ORIGIN): RegionCall[] {
  const refusal = JSON.stringify({ error: "misdirected", runner_url: runnerUrl });
  const calls: RegionCall[] = [];
  const poolTags = ["4", "a"];
  wire.region = {
    protocol: "h2",
    prewarm: () => undefined,
    addressCount: async () => poolTags.length,
    ready: async () => undefined,
    request: async (_hostname, addressIndex, authority, path, init) => {
      if (path === "/healthz") {
        const health = { ok: true, tag: poolTags[addressIndex] };
        return { status: 200, headers: {}, body: JSON.stringify(health) };
      }
      calls.push({ addressIndex, authority, method: init.method, path });
      return { status: 421, headers: {}, body: refusal };
    },
    streamRequest: async (_hostname, addressIndex, authority, path, init) => {
      calls.push({ addressIndex, authority, method: init.method, path });
      return {
        status: 421,
        headers: {},
        chunks: singleChunk(refusal),
      };
    },
    close: async () => undefined,
  } satisfies RunnerTransport;
  return calls;
}

describe("a runner 421 the SDK's pool cannot follow to the owner", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  /**
   * The account API, which knows the sandbox or answers 404 for it and
   * answers exec with `accountExec` (404 by default: it runs no command for
   * a runner's sandbox), and the owning runner by its hostname, which
   * answers its readiness lookup and replies to the command with `ownerExec`.
   */
  function useEndpoints(options: {
    sandboxId: string;
    accountKnowsSandbox: boolean;
    accountExec?: () => Response;
    ownerExec: () => Response | Promise<Response>;
  }): void {
    const { sandboxId } = options;
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url === `${DEFAULT_BASE_URL}/sandboxes/${sandboxId}`) {
        return options.accountKnowsSandbox
          ? jsonResponse({ id: sandboxId, slug: sandboxId, state: "running" })
          : jsonResponse({ error: { code: "NOT_FOUND" } }, 404);
      }
      if (method === "POST" && url === `${DEFAULT_BASE_URL}/sandboxes/${sandboxId}/exec`) {
        return (options.accountExec ?? accountNotFound)();
      }
      if (method === "GET" && url === `${OWNER_ORIGIN}/api/v1/sandboxes/${sandboxId}`) {
        return jsonResponse({
          status: "ok",
          result: { instance_id: sandboxId, state: "ready" },
        });
      }
      if (
        method === "POST" &&
        url === `${OWNER_ORIGIN}/api/v1/sandboxes/${sandboxId}/exec/stream`
      ) {
        return options.ownerExec();
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });
  }

  /** The command requests that reached the owning runner by its hostname. */
  function ownerExecs(): Array<{ body: unknown; authorization: string | undefined }> {
    return fetchMock.mock.calls
      .filter(([input]) => String(input).startsWith(OWNER_ORIGIN) && String(input).endsWith("/exec/stream"))
      .map(([, init]) => {
        const request = init as RequestInit;
        const headers = new Headers(request.headers);
        return {
          body: JSON.parse(String(request.body)),
          authorization: headers.get("authorization") ?? undefined,
        };
      });
  }

  function accountApiExecs(): unknown[] {
    return fetchMock.mock.calls.filter(
      ([input]) => String(input).startsWith(DEFAULT_BASE_URL) && String(input).endsWith("/exec"),
    );
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    delete process.env.MIOSA_RUNNER_MODE;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    wire.region = undefined;
    await closeMiosaRunnerConnections();
  });

  it("should run a box's first command on its own runner when the pool only reaches a runner that misdirects it", async () => {
    const sandboxId = "3f1c0d2e-0000-4000-8000-000000000001";
    const region = useRegion();
    useEndpoints({
      sandboxId,
      accountKnowsSandbox: true,
      ownerExec: () => execStreamResponse("hello\n"),
    });
    const provider = miosa({ apiKey: API_KEY });

    // Created by another process: nothing here has routed to this sandbox.
    // (getById's own egress-pointer read goes through the pool too, and is
    // refused the same way; the provider framework swallows that failure.)
    const sandbox = await provider.sandbox.getById(sandboxId);
    const before = region.length;
    const result = await sandbox!.runCommand("echo hello");

    expect(result.stdout).toBe("hello\n");
    expect(result.exitCode).toBe(0);
    // The pool's readiness lookup went to address 0, then both of the SDK's
    // follows went there again, because no address claims tag "3". Each was
    // refused with a 421, so the command was never sent through the pool.
    expect(region.slice(before)).toEqual(
      Array.from({ length: 3 }, () => ({
        addressIndex: 0,
        authority: OWNER_AUTHORITY,
        method: "GET",
        path: `/api/v1/sandboxes/${sandboxId}`,
      })),
    );
    // The account API, asked first, answered 404 (it runs no command for a
    // runner's sandbox); the owner got the command once, by its own hostname.
    expect(accountApiExecs()).toHaveLength(1);
    expect(ownerExecs()).toEqual([
      {
        body: expect.objectContaining({ command: "echo hello" }),
        authorization: `Bearer ${API_KEY}`,
      },
    ]);
  });

  it("should reattach a sandbox the account API does not know instead of failing its lookup with the 421", async () => {
    const sandboxId = "3f1c0d2e-0000-4000-8000-000000000002";
    useRegion();
    useEndpoints({
      sandboxId,
      accountKnowsSandbox: false,
      ownerExec: () => execStreamResponse("hello\n"),
    });
    const provider = miosa({ apiKey: API_KEY });

    const sandbox = await provider.sandbox.getById(sandboxId);
    expect(sandbox?.sandboxId).toBe(sandboxId);
    const result = await sandbox!.runCommand("echo hello");

    expect(result.stdout).toBe("hello\n");
    expect(ownerExecs()).toHaveLength(1);
    // getById's lookup recorded the sandbox as regional: the account API, which
    // doesn't know it, isn't asked to run the command.
    expect(accountApiExecs()).toHaveLength(0);
  });

  it.each([
    [
      "the connection resets after the command was sent",
      () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      },
    ],
    [
      "the runner fails the command",
      () => jsonResponse({ error: "internal_error" }, 500),
    ],
  ])("should not send the command again when %s", async (_case, ownerExec) => {
    const sandboxId = "3f1c0d2e-0000-4000-8000-000000000003";
    useRegion();
    useEndpoints({ sandboxId, accountKnowsSandbox: true, ownerExec });
    const provider = miosa({ apiKey: API_KEY });

    const sandbox = await provider.sandbox.getById(sandboxId);
    await expect(sandbox!.runCommand("echo hello")).rejects.toThrow(
      /^MIOSA runCommand failed: /,
    );

    // It may have run: it is not re-sent, to the owner or the account API
    // (whose one exec, before the owner's, answered 404 and ran nothing).
    expect(ownerExecs()).toHaveLength(1);
    expect(accountApiExecs()).toHaveLength(1);
  });

  it("should stop re-sending after a bounded number of misdirects from the owner's hostname", async () => {
    const sandboxId = "3f1c0d2e-0000-4000-8000-000000000004";
    useRegion();
    useEndpoints({
      sandboxId,
      accountKnowsSandbox: true,
      ownerExec: () => jsonResponse(misdirectedBody, 421),
    });
    const provider = miosa({ apiKey: API_KEY });

    const sandbox = await provider.sandbox.getById(sandboxId);
    await expect(sandbox!.runCommand("echo hello")).rejects.toThrow(
      "MIOSA runCommand failed: runner request failed with 421 misdirected",
    );

    // Three re-routes, each the request and the SDK's two follows. Every one
    // of them was refused, so the command never ran.
    expect(ownerExecs()).toHaveLength(9);
    expect(accountApiExecs()).toHaveLength(1);
  });

  it("should run a command on the account API when the runner's 421 names a runner that doesn't exist", async () => {
    // An account API sandbox: its id starts with a character no runner's tag
    // claims, and the pool's runners refuse it naming `0.run-us.miosa.ai`,
    // a hostname that doesn't resolve.
    const sandboxId = "0f1c0d2e-0000-4000-8000-000000000005";
    const missingRunner = "https://0.run-us.miosa.ai";
    const region = useRegion(missingRunner);
    useEndpoints({
      sandboxId,
      accountKnowsSandbox: true,
      accountExec: () => jsonResponse({ data: { stdout: "hello\n", stderr: "", exit_code: 0 } }),
      ownerExec: () => {
        throw new Error("no runner owns this sandbox");
      },
    });
    const provider = miosa({ apiKey: API_KEY });

    const sandbox = await provider.sandbox.getById(sandboxId);
    const result = await sandbox!.runCommand("echo hello");

    expect(result).toMatchObject({ stdout: "hello\n", exitCode: 0 });
    expect(accountApiExecs()).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith(missingRunner))).toBe(false);

    // Learned: the next handle sends its command straight to the account API.
    const poolCalls = region.length;
    const again = await provider.sandbox.getById(sandboxId);
    expect((await again!.runCommand("echo hello")).stdout).toBe("hello\n");
    expect(region.length).toBe(poolCalls);
    expect(accountApiExecs()).toHaveLength(2);
  });
});
