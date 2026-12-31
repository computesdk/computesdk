import * as http2 from "node:http2";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  closeMiosaConnections,
  downloadRunnerWithZstd,
  getNodeZstdCodec,
  nodeHttp2BinaryRequest,
  nodeHttp2Request,
  uploadRunnerRawWithZstd,
} from "../index";
import type { MiosaZstdCodec } from "../index";

// These tests exercise the real node:http2 transport against a local plaintext
// HTTP/2 server, the same method used to gather the live A/B evidence this
// change responds to. The rest of the suite stubs `fetch` and never takes this
// path (nodeHttp2Request is disabled under NODE_ENV=test by canUseNodeHttp2;
// these tests call it directly, bypassing that guard).

interface TestServer {
  origin: string;
  streamsSeen: number;
  sessionsSeen: Set<http2.Http2Session>;
  streamsPerSession: Map<http2.Http2Session, number>;
  close: () => Promise<void>;
}

function startServer(
  maxConcurrentStreams: number,
  responseDelayMs = 5,
): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const sessionsSeen = new Set<http2.Http2Session>();
    const streamsPerSession = new Map<http2.Http2Session, number>();
    let streamsSeen = 0;
    const server = http2.createServer({
      settings: { maxConcurrentStreams },
    });
    server.on("session", (session) => sessionsSeen.add(session));
    server.on("stream", (stream) => {
      streamsSeen += 1;
      streamsPerSession.set(
        stream.session as http2.Http2Session,
        (streamsPerSession.get(stream.session as http2.Http2Session) ?? 0) + 1,
      );
      setTimeout(() => {
        stream.respond({ ":status": 200 });
        stream.end("ok");
      }, responseDelayMs);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected an AddressInfo"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        get streamsSeen() {
          return streamsSeen;
        },
        sessionsSeen,
        streamsPerSession,
        // server.close() waits for every open session, and the client pool
        // keeps its sessions open, so end them server-side first.
        close: () =>
          new Promise((resolveClose) => {
            for (const session of sessionsSeen) session.destroy();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

async function burst(
  origin: string,
  count: number,
): Promise<Array<{ ok: boolean; status: number }>> {
  const requests = Array.from({ length: count }, () =>
    nodeHttp2Request(new URL(`${origin}/`), "GET", {}),
  );
  const settled = await Promise.allSettled(requests);
  return settled.map((result) =>
    result.status === "fulfilled"
      ? { ok: result.value.ok, status: result.value.status }
      : { ok: false, status: 0 },
  );
}

describe("http2 pool dispatch", () => {
  afterEach(() => {
    closeMiosaConnections();
  });

  it("should spread a burst across sessions rather than serialize it on one", async () => {
    const server = await startServer(250);
    try {
      const results = await burst(server.origin, 40);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(server.sessionsSeen.size).toBeGreaterThan(1);
    } finally {
      await server.close();
    }
  });

  it("should respect a low per-session stream cap once it is known", async () => {
    // A single warm-up request gives every session time to connect and
    // exchange real SETTINGS (remoteSettings is Node's own placeholder of
    // 100 until then, same as the quorum design this replaces - that cold
    // race is pre-existing and not what this change claims to fix). Once the
    // real cap (2) is known, the burst below must stay within it per
    // session: dispatch has to read each session's own advertised limit, not
    // assume every ready session has the same room.
    const server = await startServer(2);
    try {
      await burst(server.origin, 1);
      server.streamsPerSession.clear();
      // 6 requests at 2 streams each fit inside the 4-session pool, so nothing
      // has to fall back onto a saturated session and the cap must hold.
      const results = await burst(server.origin, 6);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(server.streamsSeen).toBe(7);
      expect(server.sessionsSeen.size).toBe(4);
      expect(
        Math.max(...server.streamsPerSession.values()),
      ).toBeLessThanOrEqual(2);
    } finally {
      await server.close();
    }
  });

  it("should reuse a warm session for a second burst without reconnecting", async () => {
    const server = await startServer(250);
    try {
      await burst(server.origin, 10);
      const sessionsAfterFirst = server.sessionsSeen.size;
      await burst(server.origin, 10);
      expect(server.sessionsSeen.size).toBe(sessionsAfterFirst);
    } finally {
      await server.close();
    }
  });

  it("should not stall a request behind other sessions once one session is ready", async () => {
    const server = await startServer(250, 30);
    try {
      const start = Date.now();
      await burst(server.origin, 1);
      // A cold client waits for its pool, but the wait is bounded and short:
      // loopback connect plus the server's own 30 ms response delay, well under
      // the old design's 250 ms quorum-polling ceiling.
      expect(Date.now() - start).toBeLessThan(150);
    } finally {
      await server.close();
    }
  });

  it("should spread a synchronous burst across many sessions", async () => {
    // 100 requests fired in a single turn: each must see the load the
    // previous one reserved, so no session takes the whole burst.
    const server = await startServer(250, 30);
    try {
      // Warm the pool so all 16 sessions are ready; at cold start only the
      // first connected session is eligible, which is by design.
      await burst(server.origin, 1);
      while (server.sessionsSeen.size < 4) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      server.streamsPerSession.clear();
      const results = await burst(server.origin, 100);
      expect(results.every((r) => r.ok)).toBe(true);
      const counts = [...server.streamsPerSession.values()];
      expect(counts.length).toBe(4);
      // 100 requests over 4 sessions: no session may take the whole burst.
      expect(Math.max(...counts)).toBeLessThanOrEqual(40);
    } finally {
      await server.close();
    }
  });

  it("should spread a cold burst across the whole pool instead of piling it on one session", async () => {
    // A fresh client has nothing connected. If the burst dispatches as soon as
    // the first session is ready, every request reserves its slot in the same
    // turn, before any other session has connected, so all 100 land on that one
    // session. Waiting for the pool, bounded, is what makes the burst spread.
    const server = await startServer(250, 20);
    try {
      const results = await burst(server.origin, 100);

      expect(results.every((r) => r.ok)).toBe(true);
      const counts = [...server.streamsPerSession.values()];
      expect(counts.length).toBe(4);
      expect(Math.max(...counts)).toBeLessThanOrEqual(40);
    } finally {
      await server.close();
    }
  });

  it("should clamp an unusable connect bound instead of disarming itself", async () => {
    // Node clamps a timer delay above 2^31-1 to about a millisecond, which
    // would destroy every session as it connects rather than bounding the
    // wait, so the parser must never hand such a value to setTimeout.
    const previous = process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS;
    process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS = "2592000000";
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      delay?: number,
      ...rest: unknown[]
    ) => {
      if (typeof delay === "number") delays.push(delay);
      return realSetTimeout(
        handler as never,
        delay as never,
        ...(rest as never[]),
      );
    }) as never);
    try {
      const server = await startServer(250);
      try {
        const results = await burst(server.origin, 1);
        expect(results.every((r) => r.ok)).toBe(true);
      } finally {
        await server.close();
      }
      expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
    } finally {
      spy.mockRestore();
      if (previous === undefined) {
        delete process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS;
      } else {
        process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS = previous;
      }
    }
  });

  it("should reject when a connect never completes instead of waiting on the OS", async () => {
    // A blackholed route drops the SYN silently: the socket neither connects
    // nor errors, and `http2.connect(origin, { timeout })` does not cover it.
    // Unbounded, the session keeps its pool slot and the request waits out the
    // OS connect timeout (over a minute) instead of failing fast.
    const previous = process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS;
    process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS = "250";
    try {
      const start = Date.now();
      await expect(
        nodeHttp2Request(new URL("https://10.255.255.1:443/"), "GET", {}),
      ).rejects.toThrow();
      // The bound is what matters, not which error arrives: the connect timer
      // when the route blackholes, or the OS when it reports unreachable.
      expect(Date.now() - start).toBeLessThan(5_000);
      expect(
        process.getActiveResourcesInfo().filter((r) => r === "Timeout"),
      ).toHaveLength(0);
    } finally {
      if (previous === undefined) {
        delete process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS;
      } else {
        process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS = previous;
      }
    }
  });

  it("should widen HTTP/2 receive flow-control windows on pooled sessions", async () => {
    const server = await startServer(250);
    try {
      const results = await burst(server.origin, 1);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(server.sessionsSeen.size).toBeGreaterThan(0);

      // Give the server a brief tick to apply the client's initial SETTINGS
      // and connection-level WINDOW_UPDATE frames.
      await new Promise((resolve) => setTimeout(resolve, 25));
      for (const session of server.sessionsSeen) {
        expect(session.remoteSettings.initialWindowSize).toBe(16 * 1024 * 1024);
        expect(session.remoteSettings.maxFrameSize).toBe(256 * 1024);
        // The session that served the 2-byte "ok" response has consumed 2 bytes
        // of its 32 MiB receive window; idle sessions stay at the full 32 MiB.
        expect(session.state.remoteWindowSize).toBeGreaterThanOrEqual(
          32 * 1024 * 1024 - 64,
        );
        expect(session.state.remoteWindowSize).toBeLessThanOrEqual(
          32 * 1024 * 1024,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("should reject promptly when every connection is refused", async () => {
    const server = await startServer(250);
    const origin = server.origin;
    await server.close();
    const timersBefore = process
      .getActiveResourcesInfo()
      .filter((r) => r === "Timeout").length;
    const start = Date.now();
    await expect(
      nodeHttp2Request(new URL(`${origin}/`), "GET", {}),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(Date.now() - start).toBeLessThan(900);
    expect(
      process.getActiveResourcesInfo().filter((r) => r === "Timeout"),
    ).toHaveLength(timersBefore);
  });
});

interface RecordedBinaryRequest {
  method: string;
  path: string;
  headers: http2.IncomingHttpHeaders;
  body: Buffer;
}

function startBinaryServer(
  handler: (
    req: RecordedBinaryRequest,
    stream: http2.ServerHttp2Stream,
  ) => void | Promise<void>,
): Promise<{
  origin: string;
  requests: RecordedBinaryRequest[];
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const sessions = new Set<http2.Http2Session>();
    const requests: RecordedBinaryRequest[] = [];
    const server = http2.createServer();
    server.on("session", (s) => sessions.add(s));
    server.on("stream", (stream, headers) => {
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (chunk: Buffer | Uint8Array) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        total += buf.byteLength;
      });
      stream.once("end", () => {
        const recorded: RecordedBinaryRequest = {
          method: String(headers[":method"] ?? ""),
          path: String(headers[":path"] ?? ""),
          headers,
          body: Buffer.concat(chunks, total),
        };
        requests.push(recorded);
        void Promise.resolve(handler(recorded, stream)).catch(() => {
          if (!stream.closed) {
            stream.respond({ ":status": 500 });
            stream.end("handler error");
          }
        });
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected AddressInfo"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((resolveClose) => {
            for (const s of sessions) s.destroy();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

describe("runner HTTP/2 zstd filesystem fast path", () => {
  afterEach(() => {
    closeMiosaConnections();
  });

  const makeMockCodec = (): MiosaZstdCodec => ({
    compress: async (data) => {
      // Deterministic shrink for compressible payloads: prefix + first 64 bytes + length
      if (data.byteLength >= 1024 && data[0] === 65) {
        return Buffer.from(`ZSTD_MOCK:${data.byteLength}:${data[0]}`);
      }
      // Incompressible: return slightly larger buffer
      return Buffer.concat([Buffer.from("ZSTD_BIG:"), Buffer.from(data)]);
    },
    decompress: async (data) => {
      const text = Buffer.from(data).toString("utf8");
      if (text.startsWith("ZSTD_MOCK:")) {
        const [, lenStr, byteStr] = text.split(":");
        return Buffer.alloc(Number(lenStr), Number(byteStr));
      }
      throw new Error("corrupt mock zstd frame");
    },
  });

  it("should compress runner PUT /fs/raw >= 256 KiB with zstd and keep < 256 KiB plain", async () => {
    const nativeCodec = await getNodeZstdCodec();
    const codec = nativeCodec ?? makeMockCodec();
    const server = await startBinaryServer((_req, stream) => {
      stream.respond({ ":status": 201, "content-type": "application/json" });
      stream.end(JSON.stringify({ ok: true }));
    });
    try {
      const smallPayload = "A".repeat(40 * 1024);
      const smallRes = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000001",
        path: "/tmp/small.txt",
        content: smallPayload,
        zstdCodec: codec,
      });
      expect(smallRes).toEqual({ status: 201, route: "raw" });
      expect(server.requests[0]?.headers["content-encoding"]).toBeUndefined();
      expect(server.requests[0]?.body.toString("utf8")).toBe(smallPayload);

      const largePayload = "A".repeat(512 * 1024);
      const largeRes = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000001",
        path: "/tmp/large.txt",
        content: largePayload,
        zstdCodec: codec,
      });
      expect(largeRes).toEqual({ status: 201, route: "raw" });
      expect(server.requests[1]?.headers["content-encoding"]).toBe("zstd");
      expect(server.requests[1]!.body.byteLength).toBeLessThan(
        Buffer.byteLength(largePayload, "utf8"),
      );
      const restored = await codec.decompress(server.requests[1]!.body);
      expect(restored.toString("utf8")).toBe(largePayload);
    } finally {
      await server.close();
    }
  });

  it("should fall back to plain uncompressed upload on 415 Unsupported Media Type and cache the host capability", async () => {
    const codec = makeMockCodec();
    const server = await startBinaryServer((req, stream) => {
      if (req.headers["content-encoding"] === "zstd") {
        stream.respond({ ":status": 415, "content-type": "application/json" });
        stream.end(JSON.stringify({ error: { code: "UNSUPPORTED_MEDIA_TYPE" } }));
        return;
      }
      stream.respond({ ":status": 201, "content-type": "application/json" });
      stream.end(JSON.stringify({ ok: true }));
    });
    try {
      const payload = "A".repeat(300 * 1024);
      const first = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000002",
        path: "/tmp/fallback1.txt",
        content: payload,
        zstdCodec: codec,
      });
      expect(first).toEqual({ status: 201, route: "raw" });
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]?.headers["content-encoding"]).toBe("zstd");
      expect(server.requests[1]?.headers["content-encoding"]).toBeUndefined();
      expect(server.requests[1]?.body.toString("utf8")).toBe(payload);

      // Second upload to the same origin skips zstd immediately (1 request).
      const second = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000002",
        path: "/tmp/fallback2.txt",
        content: payload,
        zstdCodec: codec,
      });
      expect(second).toEqual({ status: 201, route: "raw" });
      expect(server.requests).toHaveLength(3);
      expect(server.requests[2]?.headers["content-encoding"]).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("should skip Content-Encoding: zstd when compression does not shrink the payload", async () => {
    const codec = makeMockCodec();
    const server = await startBinaryServer((_req, stream) => {
      stream.respond({ ":status": 201 });
      stream.end("{}");
    });
    try {
      const incompressible = "B".repeat(300 * 1024);
      const res = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000003",
        path: "/tmp/random.bin",
        content: incompressible,
        zstdCodec: codec,
      });
      expect(res).toEqual({ status: 201, route: "raw" });
      expect(server.requests[0]?.headers["content-encoding"]).toBeUndefined();
      expect(server.requests[0]?.body.toString("utf8")).toBe(incompressible);
    } finally {
      await server.close();
    }
  });

  it("should advertise Accept-Encoding: zstd on download, decompress zstd responses, and pass plain responses through untouched", async () => {
    const nativeCodec = await getNodeZstdCodec();
    const codec = nativeCodec ?? makeMockCodec();
    const compressedSource = "A".repeat(300 * 1024);
    const compressedWire = await codec.compress(
      Buffer.from(compressedSource, "utf8"),
      1,
    );
    const plainSource = "plain-uncompressed-body";

    const server = await startBinaryServer((req, stream) => {
      if (req.path.includes("compressed.txt")) {
        stream.respond({
          ":status": 200,
          "content-type": "application/octet-stream",
          "content-encoding": "zstd",
          vary: "accept-encoding",
        });
        stream.end(compressedWire);
        return;
      }
      stream.respond({
        ":status": 200,
        "content-type": "application/octet-stream",
      });
      stream.end(plainSource);
    });
    try {
      // Streaming (if native createDecompressStream is present)
      const gotCompressed = await downloadRunnerWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000004",
        path: "/tmp/compressed.txt",
        zstdCodec: codec,
      });
      expect(gotCompressed).toBe(compressedSource);
      expect(server.requests[0]?.headers["accept-encoding"]).toBe("zstd");

      // Callback-only decompress path (no createDecompressStream)
      const callbackOnlyCodec: MiosaZstdCodec = {
        compress: codec.compress,
        decompress: codec.decompress,
      };
      const gotBuffered = await downloadRunnerWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000004",
        path: "/tmp/compressed.txt",
        zstdCodec: callbackOnlyCodec,
      });
      expect(gotBuffered).toBe(compressedSource);

      // Plain response without Content-Encoding passes through untouched
      const gotPlain = await downloadRunnerWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000004",
        path: "/tmp/plain.txt",
        zstdCodec: codec,
      });
      expect(gotPlain).toBe(plainSource);
      expect(server.requests[2]?.headers["accept-encoding"]).toBe("zstd");
    } finally {
      await server.close();
    }
  });

  it("should degrade cleanly to plain HTTP/2 when zstd is unavailable and refuse untrusted 421 redirects", async () => {
    const server = await startBinaryServer((req, stream) => {
      if (req.path.includes("misdirect")) {
        stream.respond({ ":status": 421, "content-type": "application/json" });
        stream.end(
          JSON.stringify({
            error: { code: "misdirected", runner_url: "https://evil.example.com" },
          }),
        );
        return;
      }
      if (req.path.includes("unexpected-zstd")) {
        stream.respond({ ":status": 200, "content-encoding": "zstd" });
        stream.end(Buffer.from("not-plain"));
        return;
      }
      if (req.method === "PUT") {
        stream.respond({ ":status": 201 });
        stream.end("{}");
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end("plain-ok");
    });
    try {
      const payload = "A".repeat(300 * 1024);
      const up = await uploadRunnerRawWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000005",
        path: "/tmp/no-zstd.txt",
        content: payload,
        zstdCodec: null,
      });
      expect(up).toEqual({ status: 201, route: "raw" });
      expect(server.requests[0]?.headers["content-encoding"]).toBeUndefined();

      const down = await downloadRunnerWithZstd({
        origin: new URL(server.origin),
        apiKey: "msk_test_zstd",
        sandboxId: "41b2c3d4-0000-0000-0000-000000000005",
        path: "/tmp/no-zstd.txt",
        zstdCodec: null,
      });
      expect(down).toBe("plain-ok");
      expect(server.requests[1]?.headers["accept-encoding"]).toBeUndefined();

      await expect(
        downloadRunnerWithZstd({
          origin: new URL(server.origin),
          apiKey: "msk_test_zstd",
          sandboxId: "41b2c3d4-0000-0000-0000-000000000005",
          path: "/tmp/unexpected-zstd.txt",
          zstdCodec: null,
        }),
      ).rejects.toThrow(/zstdDecompress is unavailable/);

      // 421 pointing outside regionHostname must NOT be followed.
      await expect(
        uploadRunnerRawWithZstd({
          origin: new URL(server.origin),
          regionHostname: "run-us.miosa.ai",
          apiKey: "msk_test_zstd",
          sandboxId: "41b2c3d4-0000-0000-0000-000000000005",
          path: "/tmp/misdirect.txt",
          content: "x",
          zstdCodec: null,
        }),
      ).rejects.toMatchObject({ status: 421, code: "misdirected" });
    } finally {
      await server.close();
    }
  });

  it("should cancel stalled binary HTTP/2 requests with ERR_HTTP2_STREAM_CANCEL and close early error streams cleanly", async () => {
    const sessions = new Set<http2.Http2Session>();
    let firstStreamClosed = false;
    const server = http2.createServer();
    server.on("session", (s) => sessions.add(s));
    server.on("stream", (stream, headers) => {
      const reqPath = String(headers[":path"] ?? "");
      if (reqPath.includes("stall")) {
        // Never respond so the client idle timeout must cancel the stream.
        return;
      }
      if (reqPath.includes("slow-active")) {
        // Drip chunks faster than the idle timeout, exceeding it in total wall
        // time, to prove healthy large transfers are not cut off.
        stream.respond({ ":status": 200 });
        let sent = 0;
        const drip = () => {
          if (stream.closed || stream.destroyed) return;
          stream.write(`chunk-${sent};`);
          sent += 1;
          if (sent < 5) setTimeout(drip, 35);
          else stream.end();
        };
        setTimeout(drip, 35);
        return;
      }
      if (reqPath.includes("early-415")) {
        // Answer 415 immediately before reading the upload body; client must
        // close the stream instead of leaving it half-open.
        stream.once("close", () => {
          firstStreamClosed = true;
        });
        stream.respond({ ":status": 415 });
        stream.end("unsupported");
        return;
      }
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 201 });
        stream.end("{}");
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected AddressInfo");
    }
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      await expect(
        nodeHttp2BinaryRequest(
          new URL(`${origin}/stall`),
          "GET",
          {},
          { timeoutMs: 80 },
        ),
      ).rejects.toMatchObject({ code: "ERR_HTTP2_STREAM_CANCEL" });

      const active = await nodeHttp2BinaryRequest(
        new URL(`${origin}/slow-active`),
        "GET",
        {},
        { timeoutMs: 120 },
      );
      expect(active.status).toBe(200);
      expect(active.body.toString("utf8")).toBe(
        "chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;",
      );

      const early = await nodeHttp2BinaryRequest(
        new URL(`${origin}/early-415`),
        "PUT",
        { "content-encoding": "zstd" },
        { body: Buffer.alloc(1024 * 1024, 65), timeoutMs: 5_000 },
      );
      expect(early.status).toBe(415);
      await new Promise((r) => setTimeout(r, 30));
      expect(firstStreamClosed).toBe(true);
    } finally {
      for (const s of sessions) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
