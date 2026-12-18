import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateosSandboxClient, type Sandbox } from "@nodeops-createos/sandbox";
import { createosSandbox, toCreateRequest } from "../index.js";
import { createosSandboxLifetime, createosSandboxMetadata, createosTimeoutMinutes } from "../metadata.js";

// `timeout_minutes` (2–1440) is optional; without it a sandbox runs until destroyed,
// so a timeout past 24 h creates one with no lifetime (the platform ends it).
afterEach(() => { vi.restoreAllMocks(); });

const H = 3_600_000;

function fakeSandbox(data: Record<string, unknown> = {}) {
  return {
    id: "sb-1",
    status: "running",
    data: { id: "sb-1", status: "running", created_at: "2026-01-01T00:00:00Z", ...data },
    refresh: vi.fn(async () => undefined),
    waitUntilRunning: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    waitUntilPaused: vi.fn(async () => undefined),
  } as unknown as Sandbox;
}

describe("createos-sandbox lifetime", () => {
  it("declares an unbounded lifetime, not extendable, with memory-preserving pause", () => {
    expect(createosSandboxLifetime).toEqual({ unbounded: true });
    expect(createosSandbox({ apiKey: "k" }).instances.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(createosSandboxMetadata().sandbox).toEqual({ lifetime: { unbounded: true, extendable: false }, pause: { memory: true }, commandLimit: { unknown: true, defaultMs: 60_000 } });
  });

  it.each([
    [undefined, undefined],
    [30_000, 2],
    [5 * 60_000 + 1, 6],
    [24 * H, 1440],
    [24 * H + 1, undefined],
    [72 * H, undefined],
  ])("maps timeout %s to timeout_minutes %s", (timeout, minutes) => {
    expect(createosTimeoutMinutes(timeout)).toBe(minutes);
    const req = toCreateRequest(timeout === undefined ? {} : { timeout }, "s-1vcpu-1gb");
    if (minutes === undefined) expect(req).not.toHaveProperty("timeout_minutes");
    else expect(req.timeout_minutes).toBe(minutes);
  });

  it("uses config.timeout when create passes none, and the caller's over it", async () => {
    const create = vi.spyOn(CreateosSandboxClient.prototype, "createSandbox").mockResolvedValue(fakeSandbox());
    await createosSandbox({ apiKey: "k", shape: "s-1vcpu-1gb", timeout: 10 * 60_000 }).instances.create({});
    expect(create.mock.calls[0][0]).toMatchObject({ timeout_minutes: 10 });
    await createosSandbox({ apiKey: "k", shape: "s-1vcpu-1gb", timeout: 10 * 60_000 }).instances.create({ timeout: 72 * H });
    expect(create.mock.calls[1][0]).not.toHaveProperty("timeout_minutes");
  });

  it("sends timeout_minutes on snapshot restore", async () => {
    const create = vi.spyOn(CreateosSandboxClient.prototype, "createSandbox").mockResolvedValue(fakeSandbox());
    await createosSandbox({ apiKey: "k" }).instances.create({ snapshotId: "snap_1", timeout: 2 * H });
    expect(create.mock.calls[0][0]).toMatchObject({ snapshot_id: "snap_1", timeout_minutes: 120 });
  });

  it("reports the lifetime from expires_at, and 0 without one", async () => {
    const withTtl = fakeSandbox({ running_at: "2026-01-01T00:00:10Z", expires_at: "2026-01-01T02:00:10Z" });
    vi.spyOn(CreateosSandboxClient.prototype, "createSandbox").mockResolvedValueOnce(withTtl).mockResolvedValueOnce(fakeSandbox());
    const p = createosSandbox({ apiKey: "k", shape: "s-1vcpu-1gb" });
    expect((await (await p.instances.create({ timeout: 2 * H })).getInfo()).timeout).toBe(2 * H);
    expect((await (await p.instances.create({})).getInfo()).timeout).toBe(0);
  });
});
