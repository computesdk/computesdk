import { describe, it, expect, vi, beforeEach } from "vitest";

const files = new Map<string, string>();
const dirs = new Set<string>();
const runCalls: string[][] = [];
const startCalls: string[][] = [];
let probeFails = false;
let mountWaitFails = false;
const createParams: Record<string, unknown>[] = [];
const lifecycleCalls: string[] = [];
const deletedSnapshots: string[] = [];
const snapshots: string[] = [];
let rejectDeletes = 0;
const fsClients: Record<string, unknown>[] = [];
const filesystems = new Map<string, { name: string; region?: string; kind?: string }>();
const fsDeleted: string[] = [];
let rejectFsDeletes = 0;
const attachedMounts: Array<{ fileSystemId: string; mountPath: string }> = [];
const detachedPaths: string[] = [];
let sandboxStatusError: Error | undefined;
let sandboxStatus: string = "running";
let listedSandboxes: Array<{ sandboxId: string; routingHint?: string }> = [];
let listError: Error | undefined;

class FakeSandbox {
  sandboxId = "sb-test";

  async run(cmd: string, options?: { args?: string[] }) {
    const args = options?.args ?? [];
    runCalls.push([cmd, ...args]);
    if (cmd === "sh") {
      if (args[1]?.includes("/proc/mounts")) {
        return mountWaitFails
          ? { stdout: "", stderr: "", exitCode: 1 }
          : { stdout: "", stderr: "", exitCode: 0 };
      }
      // Emulates the writable-workdir probe: pwd is "/", not writable, so the
      // probe falls back to $HOME.
      return probeFails
        ? { stdout: "", stderr: "boom", exitCode: 127 }
        : { stdout: "/root", stderr: "", exitCode: 0 };
    }
    if (cmd === "mkdir") {
      dirs.add(args[1]);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (cmd === "rm") {
      files.delete(args[1]);
      dirs.delete(args[1]);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  async startProcess(cmd: string, options?: { args?: string[] }) {
    startCalls.push([cmd, ...(options?.args ?? [])]);
    return { pid: 1 };
  }

  async readFile(path: string) {
    const v = files.get(path);
    if (v === undefined) throw new Error(`not found: ${path}`);
    return Buffer.from(v);
  }

  async writeFile(path: string, data: Buffer) {
    files.set(path, data.toString("utf-8"));
  }

  async listDirectory(path: string) {
    if (!dirs.has(path)) throw new Error(`not found: ${path}`);
    return { entries: [{ name: "a.txt", isDir: false, size: 3 }] };
  }

  async deleteFile(path: string) {
    if (!files.delete(path)) throw new Error(`not found: ${path}`);
  }

  async suspend() {
    lifecycleCalls.push("suspend");
  }

  async resume() {
    lifecycleCalls.push("resume");
  }

  async terminate() {}

  async status() {
    if (sandboxStatusError) throw sandboxStatusError;
    return sandboxStatus;
  }

  async attachFileSystem(fileSystemId: string, mountPath: string) {
    attachedMounts.push({ fileSystemId, mountPath });
    return {};
  }

  async detachFileSystem(mountPath: string) {
    detachedPaths.push(mountPath);
    const idx = attachedMounts.findIndex((m) => m.mountPath === mountPath);
    if (idx !== -1) attachedMounts.splice(idx, 1);
    return {};
  }

  async listFileSystems() {
    return [...attachedMounts];
  }
}

vi.mock("tensorlake", () => {
  class FakeFilesystemNotFoundError extends Error {
    constructor(name: string) {
      super(`Filesystem not found: ${name}`);
      this.name = "FilesystemNotFoundError";
    }
  }
  return {
    FilesystemNotFoundError: FakeFilesystemNotFoundError,
    FilesystemClient: class {
      constructor(options?: Record<string, unknown>) {
        fsClients.push(options ?? {});
      }
      async create(name: string, options?: { region?: string }) {
        const record = { name, ...(options?.region ? { region: options.region } : {}) };
        filesystems.set(name, record);
        return record;
      }
      async get(name: string) {
        const record = filesystems.get(name);
        if (!record || (record.kind ?? "filesystem") !== "filesystem") {
          throw new FakeFilesystemNotFoundError(name);
        }
        return record;
      }
      async list() {
        return [...filesystems.values()].map((f) => ({
          name: f.name,
          fullName: `proj/${f.name}`,
          status: "ready",
          kind: f.kind ?? "filesystem",
        }));
      }
      async delete(name: string) {
        if (rejectFsDeletes > 0) {
          rejectFsDeletes--;
          throw new Error("volume is currently attached");
        }
        if (!filesystems.delete(name)) throw new FakeFilesystemNotFoundError(name);
        fsDeleted.push(name);
      }
    },
    Sandbox: class {
      static create = async (params: Record<string, unknown>) => {
        createParams.push(params);
        return new FakeSandbox();
      };
      static connect = async (options?: { sandboxId?: string }) => {
        const sandbox = new FakeSandbox();
        if (options?.sandboxId) sandbox.sandboxId = options.sandboxId;
        return sandbox;
      };
      static list = async () => {
        if (listError) throw listError;
        return listedSandboxes;
      };
      static listSnapshots = async () => snapshots.map((snapshotId) => ({ snapshotId }));
      static deleteSnapshot = async (id: string) => {
        if (rejectDeletes > 0) {
          rejectDeletes--;
          throw new Error("snapshot is still in progress");
        }
        deletedSnapshots.push(id);
        snapshots.splice(snapshots.indexOf(id), 1);
      };
    },
    SandboxStatus: {
      RUNNING: "running",
      PENDING: "pending",
      SUSPENDED: "suspended",
      TERMINATED: "terminated",
    },
    OutputMode: { DISCARD: "discard" },
    ProcessStatus: {},
  };
});

import { tensorlake } from "../index";

describe("tensorlake relative filesystem paths", () => {
  beforeEach(() => {
    files.clear();
    dirs.clear();
    runCalls.length = 0;
    startCalls.length = 0;
    probeFails = false;
  });

  it("resolves relative paths against a writable workdir", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile("bench/file.txt", "x");
    expect(files.get("/root/bench/file.txt")).toBe("x");

    // `.` and duplicate slashes normalize; `..` is preserved for the sandbox
    // filesystem to resolve physically (a preceding component may be a symlink).
    expect(await sandbox.filesystem.readFile("./bench/file.txt")).toBe("x");
    expect(await sandbox.filesystem.exists("bench//file.txt")).toBe(true);
    await sandbox.filesystem.writeFile("a/../b.txt", "y");
    expect(files.get("/root/a/../b.txt")).toBe("y");

    await sandbox.filesystem.mkdir("bench/dir");
    expect(dirs.has("/root/bench/dir")).toBe(true);
    expect(await sandbox.filesystem.exists("bench/dir")).toBe(true);
    await sandbox.filesystem.remove("bench/file.txt");
    expect(files.has("/root/bench/file.txt")).toBe(false);

    // The workdir is probed once and cached across operations.
    expect(runCalls.filter((c) => c[0] === "sh")).toHaveLength(1);
  });

  it("does not cache a failed workdir probe", async () => {
    probeFails = true;
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    // Failed probe falls back to '/' for this op only — it is not cached.
    await sandbox.filesystem.writeFile("x.txt", "x");
    expect(files.get("/x.txt")).toBe("x");

    probeFails = false;
    await sandbox.filesystem.writeFile("y.txt", "y");
    expect(files.get("/root/y.txt")).toBe("y");
    // 4 probe attempts for the failed op, then 1 fresh probe that succeeds.
    expect(runCalls.filter((c) => c[0] === "sh")).toHaveLength(5);
  });

  it("rejects ambiguous paths in remove", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    for (const p of ["", ".", "./", "./."]) {
      await expect(sandbox.filesystem.remove(p)).rejects.toThrow();
    }
    expect(runCalls.filter((c) => c[0] === "rm")).toHaveLength(0);
  });

  it("passes absolute paths through without probing", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile("/abs/file.txt", "x");
    expect(files.get("/abs/file.txt")).toBe("x");
    expect(runCalls.filter((c) => c[0] === "sh")).toHaveLength(0);
  });

  it("starts background commands without also running them in the foreground", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    const result = await sandbox.runCommand("sleep 100", { background: true, cwd: "/tmp" });
    expect(result.exitCode).toBe(0);
    expect(startCalls).toEqual([["sh", "-c", "sleep 100"]]);
    expect(runCalls.filter((c) => c[2] === "sleep 100")).toHaveLength(0);
  });
});

describe("tensorlake pause/resume", () => {
  beforeEach(() => {
    createParams.length = 0;
    lifecycleCalls.length = 0;
  });

  it("names non-ephemeral sandboxes so they can be suspended", async () => {
    const provider = tensorlake({ apiKey: "test" });
    expect(provider.sandbox.pause).toEqual({ memory: true, createOptions: { ephemeral: false } });

    await provider.sandbox.create();
    await provider.sandbox.create({ ephemeral: false });
    await provider.sandbox.create({ ephemeral: false, name: "mine" });
    expect(createParams[0].name).toBeUndefined();
    expect(createParams[1].name).toMatch(/^computesdk-/);
    expect(createParams[2].name).toBe("mine");
  });

  it("suspends and resumes through the native handle", async () => {
    const sandbox = await tensorlake({ apiKey: "test" }).sandbox.create({ ephemeral: false });
    await sandbox.pause!();
    await sandbox.resume!();
    expect(lifecycleCalls).toEqual(["suspend", "resume"]);
  });

  it("drops the sandbox's suspend snapshots on destroy, not its checkpoints", async () => {
    deletedSnapshots.length = 0;
    snapshots.splice(0, snapshots.length, "suspend-sb-test-a", "suspend-sb-other-a", "user-checkpoint");
    rejectDeletes = 0;
    const sandbox = await tensorlake({ apiKey: "test" }).sandbox.create({ ephemeral: false });
    await sandbox.destroy();
    expect(deletedSnapshots).toEqual(["suspend-sb-test-a"]);
    expect(snapshots).toEqual(["suspend-sb-other-a", "user-checkpoint"]);
  });

  it("retries a suspend snapshot that is still settling on destroy", async () => {
    deletedSnapshots.length = 0;
    snapshots.splice(0, snapshots.length, "suspend-sb-test-a");
    rejectDeletes = 1;
    const sandbox = await tensorlake({ apiKey: "test" }).sandbox.create({ ephemeral: false });
    await sandbox.destroy();
    expect(deletedSnapshots).toEqual(["suspend-sb-test-a"]);
    expect(snapshots).toEqual([]);
  }, 10000);
});

describe("tensorlake volumes (TLFS)", () => {
  beforeEach(() => {
    createParams.length = 0;
    runCalls.length = 0;
    mountWaitFails = false;
    fsClients.length = 0;
    filesystems.clear();
    fsDeleted.length = 0;
    rejectFsDeletes = 0;
    attachedMounts.length = 0;
    detachedPaths.length = 0;
  });

  it("manages TLFS volumes through create, get, list, and delete", async () => {
    const provider = tensorlake({ apiKey: "test-key", apiUrl: "https://api.example.test" });

    const v1 = await provider.volume!.create({ name: "bench-vol-1" });
    const v2 = await provider.volume!.create({ name: "bench-vol-2", region: "us-east-1" });
    expect(v1).toMatchObject({ id: "bench-vol-1", name: "bench-vol-1" });
    expect(v2).toMatchObject({ id: "bench-vol-2", name: "bench-vol-2" });
    expect(fsClients[0]).toEqual({ apiKey: "test-key", apiUrl: "https://api.example.test" });

    expect(await provider.volume!.get("bench-vol-1")).toMatchObject({
      id: "bench-vol-1",
      name: "bench-vol-1",
    });
    expect(await provider.volume!.get("missing")).toBeNull();

    // Mixed-kind repos: Git repositories are filtered out before applying limit.
    filesystems.set("my-git-repo", { name: "my-git-repo", kind: "git" });
    const all = await provider.volume!.list();
    expect(all.map((v) => v.name)).toEqual(["bench-vol-1", "bench-vol-2"]);
    const limited = await provider.volume!.list({ limit: 1 });
    expect(limited.map((v) => v.name)).toEqual(["bench-vol-1"]);

    await provider.volume!.delete("bench-vol-1");
    expect(fsDeleted).toEqual(["bench-vol-1"]);
    // Deleting a missing volume is a no-op.
    await expect(provider.volume!.delete("missing")).resolves.toBeUndefined();
    // Deleting a name belonging to a Git repository must not delete it.
    await expect(provider.volume!.delete("my-git-repo")).resolves.toBeUndefined();
    expect(filesystems.has("my-git-repo")).toBe(true);
    expect(fsDeleted).toEqual(["bench-vol-1"]);
  });

  it("retries volume deletion while the control plane finishes detaching", async () => {
    const provider = tensorlake({ apiKey: "test" });
    await provider.volume!.create({ name: "settling-vol" });
    rejectFsDeletes = 1;
    await provider.volume!.delete("settling-vol");
    expect(fsDeleted).toEqual(["settling-vol"]);
  }, 10000);

  it("maps unified CreateInstanceOptions.volumes to Tensorlake fileSystems", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const vol = await provider.volume!.create({ name: "data-vol" });

    await provider.sandbox.create({
      volumes: [
        { volume: vol, mountPath: "/mnt/data" },
        { volume: "shared-ro", mountPath: "/mnt/ro", readOnly: true },
      ],
    });

    expect(createParams[0].fileSystems).toEqual([
      { fileSystemId: "data-vol", mountPath: "/mnt/data" },
      { fileSystemId: "shared-ro", mountPath: "/mnt/ro", readOnly: true },
    ]);
  });

  it("rejects attaching a missing volume before calling attachFileSystem", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const sandbox = await provider.sandbox.create();

    await expect(sandbox.attachVolume!("does-not-exist", "/mnt/missing")).rejects.toThrow(
      /Filesystem not found/,
    );
    expect(attachedMounts).toEqual([]);
  });

  it("attaches and detaches volumes at runtime", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const vol = await provider.volume!.create({ name: "rt-vol" });
    const sandbox = await provider.sandbox.create();

    await sandbox.attachVolume!(vol, "/mnt/rt");
    expect(attachedMounts).toEqual([{ fileSystemId: "rt-vol", mountPath: "/mnt/rt" }]);

    // Detach without mountPath resolves via listFileSystems().
    await sandbox.detachVolume!(vol);
    expect(detachedPaths).toEqual(["/mnt/rt"]);
    expect(attachedMounts).toEqual([]);

    // Explicit mountPath detaches directly; ambiguous mounts throw.
    await sandbox.attachVolume!(vol, "/mnt/a");
    await sandbox.attachVolume!(vol, "/mnt/b");
    await expect(sandbox.detachVolume!(vol)).rejects.toThrow(/Multiple matching/);
    await sandbox.detachVolume!(vol, "/mnt/b");
    expect(detachedPaths).toEqual(["/mnt/rt", "/mnt/b"]);

    // Verify guest mount/unmount settle checks ran with normalized paths.
    const mountChecks = runCalls.filter((c) => c[0] === "sh" && c[2]?.includes("/proc/mounts"));
    expect(mountChecks.map((c) => c[4])).toEqual(["/mnt/rt", "/mnt/rt", "/mnt/a", "/mnt/b", "/mnt/b"]);
    expect(mountChecks[0][2]).toContain("mountpoint -q");
    expect(mountChecks[1][2]).toContain("! mountpoint -q");
  });

  it("throws when runtime mount or unmount does not settle in the guest", async () => {
    const provider = tensorlake({ apiKey: "test" });
    const vol = await provider.volume!.create({ name: "slow-vol" });
    const sandbox = await provider.sandbox.create();

    mountWaitFails = true;
    await expect(sandbox.attachVolume!(vol, "/mnt/slow/")).rejects.toThrow(
      /mount at \/mnt\/slow did not settle/,
    );
    // Timed-out attach rolls back with a best-effort detach.
    expect(detachedPaths).toEqual(["/mnt/slow/"]);
    expect(attachedMounts).toEqual([]);
    await expect(sandbox.detachVolume!(vol, "/mnt/slow/")).rejects.toThrow(
      /unmount at \/mnt\/slow did not settle/,
    );
  });
});

describe("tensorlake getById/list", () => {
  beforeEach(() => {
    sandboxStatusError = undefined;
    sandboxStatus = "running";
    listedSandboxes = [];
    listError = undefined;
  });

  it("returns null only when the sandbox is gone", async () => {
    const provider = tensorlake({ apiKey: "test" });
    sandboxStatusError = Object.assign(new Error("Sandbox not found: missing"), {
      name: "SandboxNotFoundError",
    });
    expect(await provider.sandbox.getById("missing")).toBeNull();

    sandboxStatusError = Object.assign(new Error("missing"), { statusCode: 404 });
    expect(await provider.sandbox.getById("missing")).toBeNull();
  });

  it("propagates transient getById failures instead of reporting not found", async () => {
    const provider = tensorlake({ apiKey: "test" });
    sandboxStatusError = new Error("network unavailable");
    await expect(provider.sandbox.getById("sb-test")).rejects.toThrow(/network unavailable/);
  });

  it("returns a handle for a live sandbox and for pending or suspended ones", async () => {
    const provider = tensorlake({ apiKey: "test" });
    expect((await provider.sandbox.getById("sb-live"))?.instanceId).toBe("sb-live");

    sandboxStatus = "pending";
    expect((await provider.sandbox.getById("sb-pending"))?.instanceId).toBe("sb-pending");

    sandboxStatus = "suspended";
    expect((await provider.sandbox.getById("sb-suspended"))?.instanceId).toBe("sb-suspended");
  });

  it("returns null for a terminated sandbox", async () => {
    sandboxStatus = "terminated";
    expect(await tensorlake({ apiKey: "test" }).sandbox.getById("sb-dead")).toBeNull();
  });

  it("propagates list failures instead of returning an empty list", async () => {
    listError = new Error("unauthorized");
    await expect(tensorlake({ apiKey: "test" }).sandbox.list()).rejects.toThrow(/unauthorized/);
  });

  it("lists every sandbox the SDK returns", async () => {
    listedSandboxes = [
      { sandboxId: "sb-a", routingHint: "r1" },
      { sandboxId: "sb-b" },
    ];
    const list = await tensorlake({ apiKey: "test" }).sandbox.list();
    expect(list.map((entry) => entry.instanceId)).toEqual(["sb-a", "sb-b"]);
  });
});
