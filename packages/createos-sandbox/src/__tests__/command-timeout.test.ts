import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreateosSandboxClient, type Sandbox } from "@nodeops-createos/sandbox";

// Command timeouts: CreateOS exec takes no deadline and the SDK's 60 s HTTP
// timeout only aborts the request. No timeout runs one exec with the HTTP timeout
// off; a timeout runs as a shell job whose in-box watchdog kills it and reports 124.
const mocks = vi.hoisted(() => ({ viaShell: vi.fn() }));

vi.mock("@computesdk/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@computesdk/provider")>()),
  runCommandViaShell: mocks.viaShell,
}));

import { createosSandbox } from "../index.js";

function fakeSandbox() {
  const runCommand = vi.fn(async (cmd: string, args: string[], _opts?: unknown) => {
    const path = args[0] ?? "";
    const stdout = cmd !== "cat" ? "" : path.endsWith(".code") ? "0" : path.endsWith("len") ? "2" : "ok";
    return { result: { stdout, stderr: "", exit_code: 0 }, exec_ms: 5 };
  });
  const sandbox = {
    id: "sb-1",
    status: "running",
    data: { id: "sb-1", status: "running", created_at: "2026-01-01T00:00:00Z" },
    refresh: vi.fn(async () => undefined),
    waitUntilRunning: vi.fn(async () => undefined),
    runCommand,
  } as unknown as Sandbox;
  return { sandbox, runCommand };
}

async function create(sandbox: Sandbox) {
  vi.spyOn(CreateosSandboxClient.prototype, "createSandbox").mockResolvedValue(sandbox);
  return createosSandbox({ apiKey: "k", shape: "s-1vcpu-1gb" }).instances.create({});
}

describe("createos-sandbox runCommand timeout", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.viaShell.mockReset();
  });

  it("runs one exec with the HTTP timeout off when no timeout is given", async () => {
    const { sandbox, runCommand } = fakeSandbox();
    const result = await (await create(sandbox)).runCommand("sleep 1000");
    expect(result).toMatchObject({ stdout: "ok", exitCode: 0 });
    expect(mocks.viaShell).not.toHaveBeenCalled();
    expect(runCommand.mock.calls[0][0]).toBe("sh");
    expect(runCommand.mock.calls[0][2]).toEqual({ timeoutMs: 0 });
  });

  it("runs a command with a timeout as a shell job, which returns 124 on timeout", async () => {
    mocks.viaShell.mockResolvedValue({ stdout: "", stderr: "", exitCode: 124, durationMs: 1000 });
    const { sandbox, runCommand } = fakeSandbox();
    const result = await (await create(sandbox)).runCommand("sleep 1000", { timeout: 1000 });
    expect(result.exitCode).toBe(124);
    expect(mocks.viaShell).toHaveBeenCalledWith(expect.any(Function), "sleep 1000", expect.objectContaining({ timeout: 1000 }));

    // The shell tier's own execs carry an HTTP timeout past their own deadline.
    const run = mocks.viaShell.mock.calls[0][0];
    await expect(run("echo hi", { timeout: 60_000 })).resolves.toMatchObject({ exitCode: 0 });
    expect(runCommand.mock.calls[0][2]).toEqual({ timeoutMs: 90_000 });
  });
});
