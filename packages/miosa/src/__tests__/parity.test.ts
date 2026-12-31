import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCompute } from "@computesdk/provider";

import {
  DEFAULT_BASE_URL,
  MIOSA_SIZE_CONTRACTS,
  closeMiosaRunnerConnections,
  miosa,
} from "../index";
import type { MiosaSandboxRecord } from "../index";

const runnerSpies = vi.hoisted(() => ({
  createSandbox: vi.fn(),
  checkpoint: vi.fn(),
  fork: vi.fn(),
  deleteCheckpoint: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  correctedTagFor: vi.fn().mockReturnValue(undefined),
  fsRead: vi.fn(),
  fsWrite: vi.fn(),
  fsRemove: vi.fn(),
  fsUpload: vi.fn(),
  fsDownload: vi.fn(),
}));

vi.mock("@miosa/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@miosa/sdk")>();
  return {
    ...actual,
    RunnerClient: vi.fn().mockImplementation(() => ({
      createSandbox: runnerSpies.createSandbox,
      checkpoint: runnerSpies.checkpoint,
      fork: runnerSpies.fork,
      deleteCheckpoint: runnerSpies.deleteCheckpoint,
      get: vi.fn().mockResolvedValue({ state: "ready" }),
      close: runnerSpies.close,
      correctedTagFor: runnerSpies.correctedTagFor,
      filesystem: {
        read: runnerSpies.fsRead,
        write: runnerSpies.fsWrite,
        remove: runnerSpies.fsRemove,
        upload: runnerSpies.fsUpload,
        download: runnerSpies.fsDownload,
        decode: (bytes: { data: string }) =>
          new Uint8Array(Buffer.from(bytes.data, "base64")),
      },
    })),
  };
});

const API_KEY = "msk_test_0123456789abcdef";
const VOL_ID = "11111111-2222-3333-4444-555555555555";
const VOL_ID_2 = "22222222-3333-4444-5555-666666666666";
const ATT_ID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const ATT_ID_2 = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";

type FetchMock = ReturnType<typeof vi.fn>;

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

describe("miosa OCI, sizing, volume, lifecycle, and snapshot parity", () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    process.env.MIOSA_RUNNER_MODE = "0";
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    runnerSpies.createSandbox.mockReset();
    runnerSpies.checkpoint.mockReset();
    runnerSpies.fork.mockReset();
    runnerSpies.deleteCheckpoint.mockReset();
    runnerSpies.correctedTagFor.mockReset().mockReturnValue(undefined);
    runnerSpies.fsRead.mockReset();
    runnerSpies.fsWrite.mockReset();
    runnerSpies.fsRemove.mockReset();
    runnerSpies.fsUpload.mockReset();
    runnerSpies.fsDownload.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.MIOSA_RUNNER_MODE;
    delete process.env.MIOSA_RUNTIME;
    delete process.env.MIOSA_SANDBOX_RUNTIME_PROFILE;
    await closeMiosaRunnerConnections();
  });

  describe("OCI image forwarding", () => {
    it("should trim and forward options.image to POST /sandboxes", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({ image: " alpine:3.20 " });
      expect(requestBody(fetchMock).image).toBe("alpine:3.20");
    });

    it("should omit blank image strings", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({ image: "   " });
      expect(requestBody(fetchMock)).not.toHaveProperty("image");
    });

    it("should work through createCompute direct mode", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const compute = createCompute({
        defaultProvider: miosa({ apiKey: API_KEY }),
      });

      const sandbox = await compute.sandbox.create({ image: "python:3.12-slim" });
      expect(sandbox.sandboxId).toBe(sandboxRecord().id);
      expect(requestBody(fetchMock).image).toBe("python:3.12-slim");
    });
  });

  describe("MIOSA size contract and explicit resource options", () => {
    it("should match MIOSA Engine.ComputeCatalog canonical sandbox tiers", () => {
      expect(MIOSA_SIZE_CONTRACTS).toEqual({
        xs: { size: "xs", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 },
        sm: { size: "xs", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 },
        md: { size: "small", vcpus: 2, memoryMiB: 4096, diskMiB: 10240 },
        lg: { size: "medium", vcpus: 4, memoryMiB: 8192, diskMiB: 20480 },
        xl: { size: "large", vcpus: 8, memoryMiB: 16384, diskMiB: 40960 },
        "2xl": { size: "xl", vcpus: 16, memoryMiB: 32768, diskMiB: 81920 },
      });
    });

    const hintCases: Array<{
      label: string;
      options: Record<string, unknown>;
      expectedSize: string;
    }> = [
      { label: "1 vCPU / 1024 MB -> xs", options: { vcpus: 1, memory: 1024 }, expectedSize: "xs" },
      { label: "1 vCPU / 2048 MB -> xs", options: { vcpus: 1, memory: 2048 }, expectedSize: "xs" },
      { label: "2 vCPU / 4096 MB -> small", options: { vcpus: 2, memory: 4096 }, expectedSize: "small" },
      { label: "4 vCPU / 8192 MB -> medium", options: { vcpus: 4, memory: 8192 }, expectedSize: "medium" },
      { label: "8 vCPU / 16384 MB -> large", options: { vcpus: 8, memory: 16384 }, expectedSize: "large" },
      { label: "8 vCPU alone -> large", options: { vcpus: 8 }, expectedSize: "large" },
      { label: "16 vCPU / 32768 MB -> xl", options: { vcpus: 16, memory: 32768 }, expectedSize: "xl" },
      { label: "oversized 32 vCPU -> clamps to xl", options: { vcpus: 32, memory: 65536 }, expectedSize: "xl" },
      { label: "nested resources 8 vCPU / 16384 MB -> large", options: { resources: { cpu: 8, memory: 16384 } }, expectedSize: "large" },
      { label: "cpuCount + memoryMb -> medium", options: { cpuCount: 4, memoryMb: 8192 }, expectedSize: "medium" },
    ];

    for (const tc of hintCases) {
      it(`should fit ${tc.label}`, async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
        const provider = miosa({ apiKey: API_KEY });

        await provider.instances.create(tc.options as never);
        expect(requestBody(fetchMock).size).toBe(tc.expectedSize);
      });
    }

    it("should keep bare create() defaults unchanged", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create();
      expect(requestBody(fetchMock)).toEqual({
        wait: true,
        response_format: "compact",
        persistent: false,
        timeout_sec: 300,
      });
    });

    it("should forward explicit custom cpu_count, memory_mb, and disk_size_mb without size", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({
        vcpus: 3,
        memory: 5000,
        diskSizeMb: 12000,
      } as never);
      const body = requestBody(fetchMock);
      expect(body).not.toHaveProperty("size");
      expect(body.cpu_count).toBe(3);
      expect(body.memory_mb).toBe(5000);
      expect(body.disk_size_mb).toBe(12000);
    });

    it("should forward native snake_case cpu_count and memory_mb directly", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({
        cpu_count: 4,
        memory_mb: 4096,
        disk_size_mb: 30720,
      } as never);
      const body = requestBody(fetchMock);
      expect(body).not.toHaveProperty("size");
      expect(body.cpu_count).toBe(4);
      expect(body.memory_mb).toBe(4096);
      expect(body.disk_size_mb).toBe(30720);
    });

    it("should route custom resource triples to the account API even with runnerMode enabled", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({
        cpu_count: 4,
        memory_mb: 4096,
        disk_size_mb: 30720,
      } as never);
      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();
      expect(requestBody(fetchMock)).toMatchObject({
        cpu_count: 4,
        memory_mb: 4096,
        disk_size_mb: 30720,
      });
    });

    it("should honor named size alongside explicit disk_size_mb", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
      const provider = miosa({ apiKey: API_KEY });

      await provider.instances.create({ size: "medium", diskSizeMb: 30720 } as never);
      const body = requestBody(fetchMock);
      expect(body.size).toBe("medium");
      expect(body.disk_size_mb).toBe(30720);
      expect(body).not.toHaveProperty("cpu_count");
      expect(body).not.toHaveProperty("memory_mb");
    });

    it("should reject sizeClass combined with diskMiB or disk", async () => {
      const provider = miosa({ apiKey: API_KEY });
      for (const field of ["diskMiB", "disk"]) {
        await expect(
          provider.instances.create({ sizeClass: "md", [field]: 20480 } as never),
        ).rejects.toMatchObject({ code: "conflict" });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should honor runtimeProfile, runtime_profile, persistent, and MIOSA_SANDBOX_RUNTIME_PROFILE", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));

      const provider = miosa({ apiKey: API_KEY, runtimeProfile: "soma" });
      await provider.instances.create({
        size: "small",
        persistent: true,
        runtimeProfile: "standard",
      } as never);
      expect(requestBody(fetchMock)).toMatchObject({
        size: "small",
        persistent: true,
        runtime_profile: "standard",
      });

      await provider.instances.create({ runtime_profile: "auto" } as never);
      expect(requestBody(fetchMock).runtime_profile).toBe("auto");

      // Generic ComputeSDK runtime values like "node" are ignored instead of throwing.
      const plainProvider = miosa({ apiKey: API_KEY });
      await plainProvider.instances.create({ runtime: "node" });
      expect(requestBody(fetchMock)).not.toHaveProperty("runtime_profile");

      process.env.MIOSA_SANDBOX_RUNTIME_PROFILE = "soma";
      await plainProvider.instances.create();
      expect(requestBody(fetchMock).runtime_profile).toBe("soma");
    });

    it("should reject an invalid explicit runtimeProfile", async () => {
      const provider = miosa({ apiKey: API_KEY });
      await expect(
        provider.instances.create({ runtimeProfile: "bogus" } as never),
      ).rejects.toThrow(/Invalid MIOSA sandbox runtime profile/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("volumes", () => {
    it("should create, get by UUID or name, list with limit, and delete volumes via /volumes", async () => {
      const volRecord = {
        id: VOL_ID,
        name: "bench-vol",
        size_bytes: 2_147_483_648,
        backend: "local",
        status: "available",
        metadata: { purpose: "bench" },
      };
      const volRecord2 = {
        id: VOL_ID_2,
        name: "other-vol",
        size_bytes: 1_073_741_824,
        backend: "local",
        status: "available",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: volRecord }, 201))
        .mockResolvedValueOnce(jsonResponse({ data: volRecord }))
        .mockResolvedValueOnce(jsonResponse({ data: [volRecord, volRecord2] }))
        .mockResolvedValueOnce(jsonResponse({ data: [volRecord, volRecord2] }))
        .mockResolvedValueOnce(jsonResponse({ data: [volRecord, volRecord2] }))
        .mockResolvedValueOnce(
          jsonResponse({ data: { ...volRecord, status: "deleting" } }),
        );

      const provider = miosa({ apiKey: API_KEY });

      const created = await provider.volume.create({
        name: "bench-vol",
        sizeBytes: 2_147_483_648,
        metadata: { purpose: "bench" },
      });
      expect(created).toEqual({
        id: VOL_ID,
        name: "bench-vol",
        sizeBytes: 2_147_483_648,
        status: "available",
        backend: "local",
        native: volRecord,
      });
      expect(requestBody(fetchMock)).toEqual({
        name: "bench-vol",
        backend: "local",
        size_bytes: 2_147_483_648,
        metadata: { purpose: "bench" },
      });

      const byId = await provider.volume.get(VOL_ID);
      expect(byId?.id).toBe(VOL_ID);
      expect(lastRequest(fetchMock).url).toBe(`${DEFAULT_BASE_URL}/volumes/${VOL_ID}`);

      const byName = await provider.volume.get("bench-vol");
      expect(byName?.id).toBe(VOL_ID);
      expect(lastRequest(fetchMock).url).toBe(`${DEFAULT_BASE_URL}/volumes`);

      const limited = await provider.volume.list({ limit: 1 });
      expect(limited).toHaveLength(1);
      expect(limited[0]?.id).toBe(VOL_ID);

      expect(await provider.volume.list({ limit: 0 })).toEqual([]);

      await provider.volume.delete("bench-vol");
      expect(lastRequest(fetchMock).url).toBe(`${DEFAULT_BASE_URL}/volumes/${VOL_ID}`);
      expect(lastRequest(fetchMock).init.method).toBe("DELETE");
    });

    it("should return null on 404 from volume.get and rethrow non-404 errors", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: "volume not found" }, 404))
        .mockResolvedValueOnce(jsonResponse({ error: "forbidden" }, 403));

      const provider = miosa({ apiKey: API_KEY });
      expect(await provider.volume.get(VOL_ID)).toBeNull();
      await expect(provider.volume.get(VOL_ID)).rejects.toThrow(/403/);
    });

    it("should treat deleting a missing volume as idempotent", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));
      const provider = miosa({ apiKey: API_KEY });
      await expect(provider.volume.delete(VOL_ID)).resolves.toBeUndefined();
    });

    it("should attach, listVolumes, and detach by attachment ID via /sandboxes/:id/volumes", async () => {
      const record = sandboxRecord();
      const attRecord = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/bench-volume",
        read_only: false,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: attRecord }, 201))
        .mockResolvedValueOnce(jsonResponse({ data: [attRecord] }))
        .mockResolvedValueOnce(
          jsonResponse({ data: { ...attRecord, status: "detached" } }),
        );

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.attachVolume!({ id: VOL_ID, name: "bench-vol" }, "/mnt/bench-volume");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
      );
      expect(requestBody(fetchMock)).toEqual({
        volume_id: VOL_ID,
        mount_path: "/mnt/bench-volume",
      });

      const listed = await sandbox.listVolumes();
      expect(listed).toEqual([attRecord]);
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
      );

      await sandbox.detachVolume!({ id: VOL_ID }, "/mnt/bench-volume");
      expect(lastRequest(fetchMock).url).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`,
      );
      expect(lastRequest(fetchMock).init.method).toBe("DELETE");
    });

    it("should resolve attachment ID via GET /sandboxes/:id/volumes when detaching without mountPath", async () => {
      const record = sandboxRecord();
      const att1 = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/a",
        read_only: false,
        status: "attached",
      };
      const att2 = {
        id: ATT_ID_2,
        volume_id: VOL_ID_2,
        computer_id: record.id,
        mount_path: "/mnt/b",
        read_only: true,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: [att1, att2] }))
        .mockResolvedValueOnce(jsonResponse({ data: { ...att1, status: "detached" } }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.detachVolume!(VOL_ID);
      const calls = fetchMock.mock.calls.slice(-2).map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
      }));
      expect(calls).toEqual([
        { url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`, method: "GET" },
        { url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`, method: "DELETE" },
      ]);
    });

    it("should verify inline create-time volumes via GET /sandboxes/:id/volumes, cache attachment id, and skip post-boot attach", async () => {
      const record = sandboxRecord();
      const att = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/data",
        read_only: true,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: [att] }))
        .mockResolvedValueOnce(jsonResponse({ data: { ...att, status: "detached" } }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create({
        volumes: [
          { volume: { id: VOL_ID }, mountPath: "/mnt/data", readOnly: true },
        ],
      });

      expect(sandbox.sandboxId).toBe(record.id);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit)?.body)),
      ).toMatchObject({
        wait: true,
        volumes: [{ volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true }],
      });

      // Detach uses the attachment id populated during create-time verification
      // without issuing another GET /sandboxes/:id/volumes round trip.
      await sandbox.detachVolume?.(VOL_ID, "/mnt/data");

      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
      }));
      expect(calls).toEqual([
        { url: `${DEFAULT_BASE_URL}/sandboxes`, method: "POST" },
        { url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`, method: "GET" },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`,
          method: "DELETE",
        },
      ]);
    });

    it("should accept inline create-time attachments embedded in the POST /sandboxes response without GET or explicit attach", async () => {
      const att = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: "01955555-5555-7555-8555-555555555555",
        mount_path: "/mnt/data",
        read_only: true,
        status: "attached",
      };
      const record = sandboxRecord({
        id: att.computer_id,
        volume_attachments: [att],
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: { ...att, status: "detached" } }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create({
        volumes: [
          { volume: { id: VOL_ID }, mountPath: "/mnt/data", readOnly: true },
        ],
      });

      expect(sandbox.sandboxId).toBe(record.id);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Attachment id was cached from the create response so detach skips GET.
      await sandbox.detachVolume?.(VOL_ID, "/mnt/data");
      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
      }));
      expect(calls).toEqual([
        { url: `${DEFAULT_BASE_URL}/sandboxes`, method: "POST" },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`,
          method: "DELETE",
        },
      ]);
    });

    it("should fall back to explicit POST /sandboxes/:id/volumes when inline create-time volumes are omitted (e.g. auto landing on Firecracker or older control plane)", async () => {
      const record = sandboxRecord({
        id: "01955555-5555-7555-8555-555555555556",
        runtime: "firecracker",
      });
      const att = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/data",
        read_only: true,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: [] }))
        .mockResolvedValueOnce(jsonResponse({ data: att }, 201))
        .mockResolvedValueOnce(jsonResponse({ data: { ...att, status: "detached" } }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create({
        runtime: "auto",
        volumes: [
          { volume: { id: VOL_ID }, mountPath: "/mnt/data", readOnly: true },
        ],
      } as never);

      expect(sandbox.sandboxId).toBe(record.id);
      await sandbox.detachVolume?.(VOL_ID, "/mnt/data");

      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
        body: (init as RequestInit)?.body
          ? JSON.parse(String((init as RequestInit).body))
          : undefined,
      }));
      expect(calls).toEqual([
        {
          url: `${DEFAULT_BASE_URL}/sandboxes`,
          method: "POST",
          body: expect.objectContaining({
            wait: true,
            runtime_profile: "auto",
            volumes: [{ volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true }],
          }),
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "GET",
          body: undefined,
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "POST",
          body: { volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true },
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`,
          method: "DELETE",
          body: undefined,
        },
      ]);
    });

    it("should clean up sandbox if fallback explicit attach fails after control plane drops inline volumes", async () => {
      const record = sandboxRecord({
        id: "01955555-5555-7555-8555-555555555557",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: [] }))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: "volume attachment failed",
              code: "VOLUME_ATTACH_FAILED",
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({ id: record.id, state: "destroyed" }),
        );

      const provider = miosa({ apiKey: API_KEY });

      await expect(
        provider.instances.create({
          volumes: [
            { volume: { id: VOL_ID }, mountPath: "/mnt/data", readOnly: true },
          ],
        }),
      ).rejects.toThrow(/VOLUME_ATTACH_FAILED/);

      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
        body: (init as RequestInit)?.body
          ? JSON.parse(String((init as RequestInit).body))
          : undefined,
      }));
      expect(calls).toEqual([
        {
          url: `${DEFAULT_BASE_URL}/sandboxes`,
          method: "POST",
          body: expect.objectContaining({
            wait: true,
            volumes: [{ volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true }],
          }),
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "GET",
          body: undefined,
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "POST",
          body: { volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true },
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}`,
          method: "DELETE",
          body: undefined,
        },
      ]);
    });

    it("should attach create-time volumes post-create on Firecracker and clean up sandbox if attach fails", async () => {
      const record = sandboxRecord();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: "volume attachment failed",
              code: "VOLUME_ATTACH_FAILED",
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({ id: record.id, state: "destroyed" }),
        );

      const provider = miosa({ apiKey: API_KEY });

      await expect(
        provider.instances.create({
          runtime: "firecracker",
          volumes: [
            { volume: { id: VOL_ID }, mountPath: "/mnt/data", readOnly: true },
          ],
        } as never),
      ).rejects.toThrow(/VOLUME_ATTACH_FAILED/);

      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method,
        body: (init as RequestInit)?.body
          ? JSON.parse(String((init as RequestInit).body))
          : undefined,
      }));
      expect(calls).toEqual([
        {
          url: `${DEFAULT_BASE_URL}/sandboxes`,
          method: "POST",
          body: expect.objectContaining({
            wait: true,
            runtime_profile: "standard",
          }),
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "POST",
          body: { volume_id: VOL_ID, mount_path: "/mnt/data", read_only: true },
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}`,
          method: "DELETE",
          body: undefined,
        },
      ]);
      expect(calls[0]?.body).not.toHaveProperty("volumes");
    });

    it("should fail fast before creating a sandbox if a create-time volume name does not exist", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
      const provider = miosa({ apiKey: API_KEY });

      await expect(
        provider.instances.create({
          volumes: [{ volume: "missing-vol", mountPath: "/mnt/data" }],
        }),
      ).rejects.toThrow(/not found/);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(lastRequest(fetchMock).url).toBe(`${DEFAULT_BASE_URL}/volumes`);
    });

    it("should expose listVolumes on getById and list results as well as native handle", async () => {
      const record = sandboxRecord();
      const att = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/data",
        read_only: false,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ data: [record] }))
        .mockResolvedValueOnce(jsonResponse({ data: [att] }))
        .mockResolvedValueOnce(jsonResponse({ data: [att] }));

      const provider = miosa({ apiKey: API_KEY });
      const sandboxes = await provider.instances.list();
      expect(sandboxes).toHaveLength(1);
      expect(await sandboxes[0]!.listVolumes()).toEqual([att]);
      const native = sandboxes[0]!.getInstance() as unknown as {
        listVolumes(): Promise<unknown[]>;
      };
      expect(await native.listVolumes()).toEqual([att]);
    });
  });

  describe("pause, resume, and snapshots", () => {
    it("should route Firecracker create directly to account API so pause/resume work with default runnerMode", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const record = sandboxRecord();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: { id: record.id, state: "paused" } }))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord({ state: "paused" })))
        .mockResolvedValueOnce(jsonResponse({ data: { id: record.id, state: "running" } }))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord({ state: "running" })));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create({ runtime: "firecracker" });

      expect(runnerSpies.createSandbox).not.toHaveBeenCalled();

      await sandbox.pause!();
      expect((await sandbox.getInfo()).status).toBe("stopped");

      await sandbox.resume!();
      expect((await sandbox.getInfo()).status).toBe("running");
    });

    it("should return synchronous ready SOMA snapshots immediately without polling", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            data: {
              id: "snap-soma-1",
              sandbox_id: "sb-1",
              status: "ready",
              comment: "instant",
              created_at: "2026-12-04T00:00:00Z",
            },
          },
          201,
        ),
      );
      const provider = miosa({ apiKey: API_KEY });
      const snap = await provider.snapshot!.create("sb-1", { name: "instant" });
      expect(snap.id).toBe("snap-soma-1");
      expect(snap.status).toBe("ready");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("should run default snapshots natively on the regional runner and keep account-API fallback for runnerMode: false", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const sourceId = "41b2c3d4-0000-0000-0000-000000000010";
      const forkedId = "41b2c3d4-0000-0000-0000-000000000011";
      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: sourceId,
        runnerUrl: "https://4.run-us.miosa.ai",
        data: sandboxRecord({ id: sourceId }),
      });
      runnerSpies.checkpoint.mockResolvedValueOnce({
        instance_id: sourceId,
        checkpoint_id: "ckpt-runner-1",
      });
      runnerSpies.fork.mockResolvedValueOnce({
        id: forkedId,
        sandbox_id: forkedId,
        runnerUrl: "https://4.run-us.miosa.ai",
        state: "ready",
        data: { id: forkedId, state: "ready" },
      });
      runnerSpies.deleteCheckpoint.mockResolvedValueOnce({
        deleted: true,
        checkpoint_id: "ckpt-runner-1",
      });

      const provider = miosa({ apiKey: API_KEY });
      expect(provider.snapshot!.capabilities?.createOptions).toBeUndefined();

      const source = await provider.instances.create(
        provider.snapshot!.capabilities!.createOptions as never,
      );
      expect(runnerSpies.createSandbox).toHaveBeenCalledTimes(1);

      const snap = await provider.snapshot!.create(source.sandboxId, {
        name: "bench",
      });
      expect(snap.id).toBe(`rcp:4:${sourceId}:ckpt-runner-1`);
      expect(runnerSpies.checkpoint).toHaveBeenCalledWith(sourceId);

      const restored = await provider.instances.create({ snapshotId: snap.id });
      expect(restored.sandboxId).toBe(forkedId);
      expect(runnerSpies.fork).toHaveBeenCalledWith(sourceId, {
        checkpointId: "ckpt-runner-1",
      });

      await provider.snapshot!.delete(snap.id);
      expect(runnerSpies.deleteCheckpoint).toHaveBeenCalledWith("ckpt-runner-1", {
        sandboxId: sourceId,
        tag: "4",
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Explicit runnerMode: false and non-runner snapshotIds still use account API.
      const accountSource = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000012",
      });
      const accountRestored = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000013",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(accountSource, 201))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              data: {
                id: "snap-soma-2",
                sandbox_id: accountSource.id,
                status: "ready",
                comment: "bench",
                created_at: "2026-12-05T00:00:00Z",
              },
            },
            201,
          ),
        )
        .mockResolvedValueOnce(jsonResponse(accountRestored, 201));

      const accountSb = await provider.instances.create({
        runnerMode: false,
      } as never);
      const accountSnap = await provider.snapshot!.create(accountSb.sandboxId, {
        name: "bench",
      });
      expect(accountSnap.id).toBe("snap-soma-2");
      const accountRestoreSb = await provider.instances.create({
        snapshotId: accountSnap.id,
      });
      expect(accountRestoreSb.sandboxId).toBe(accountRestored.id);
      expect(requestBody(fetchMock).snapshot_id).toBe("snap-soma-2");
    });

    it.each([
      "ubuntu:24.04",
      "ubuntu:noble",
      "ubuntu:latest",
      "docker.io/library/ubuntu:24.04",
      "python:3.12-slim",
    ])(
      "should allow OCI image %s to route through the regional runner",
      async (image) => {
        delete process.env.MIOSA_RUNNER_MODE;
        const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000040";
        runnerSpies.createSandbox.mockResolvedValueOnce({
          id: runnerSandboxId,
          runnerUrl: "https://3.run-us.miosa.ai",
          data: sandboxRecord({ id: runnerSandboxId }),
        });

        const provider = miosa({ apiKey: API_KEY });
        const sandbox = await provider.instances.create({ image });

        expect(sandbox.sandboxId).toBe(runnerSandboxId);
        expect(runnerSpies.createSandbox).toHaveBeenCalledWith(
          expect.objectContaining({ image }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(["small", "medium", "large"] as const)(
      "should allow named size %s to route through the regional runner",
      async (size) => {
        delete process.env.MIOSA_RUNNER_MODE;
        const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000041";
        runnerSpies.createSandbox.mockResolvedValueOnce({
          id: runnerSandboxId,
          runnerUrl: "https://3.run-us.miosa.ai",
          data: sandboxRecord({ id: runnerSandboxId }),
        });

        const provider = miosa({ apiKey: API_KEY });
        const sandbox = await provider.instances.create({ size } as never);

        expect(sandbox.sandboxId).toBe(runnerSandboxId);
        expect(runnerSpies.createSandbox).toHaveBeenCalledWith(
          expect.objectContaining({ size }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("should wait out 409 RESOURCE_NOT_RUNNING on a freshly restored account sandbox during readFile", async () => {
      const freshRecord = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000012",
        created_at: new Date().toISOString(),
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(freshRecord, 201))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                code: "RESOURCE_NOT_RUNNING",
                message: "sandbox must be in running state to access the filesystem",
              },
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({ data: { stdout: "", stderr: "", exit_code: 0 } }),
        )
        .mockResolvedValueOnce(new Response("restored-marker", { status: 200 }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create({ snapshotId: "snap-1" });
      const content = await sandbox.filesystem.readFile("/workspace/marker.txt");

      expect(content).toBe("restored-marker");
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith(`/sandboxes/${freshRecord.id}/exec`),
        ),
      ).toBe(true);
    });
  });

  describe("review hardening (tembo feedback)", () => {
    it("should fall back to listing live attachments when a cached attachment id 404s on detach", async () => {
      const record = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000020",
      });
      const initialAtt = {
        id: ATT_ID,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/data",
        read_only: false,
        status: "attached",
      };
      const recreatedAtt = {
        id: ATT_ID_2,
        volume_id: VOL_ID,
        computer_id: record.id,
        mount_path: "/mnt/data",
        read_only: false,
        status: "attached",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(jsonResponse({ data: initialAtt }, 201))
        .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
        .mockResolvedValueOnce(jsonResponse({ data: [recreatedAtt] }))
        .mockResolvedValueOnce(
          jsonResponse({ data: { ...recreatedAtt, status: "detached" } }),
        );

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();
      await sandbox.attachVolume!(VOL_ID, "/mnt/data");

      await sandbox.detachVolume!(VOL_ID, "/mnt/data");

      const calls = fetchMock.mock.calls.slice(-3).map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit)?.method ?? "GET",
      }));
      expect(calls).toEqual([
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID}`,
          method: "DELETE",
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes`,
          method: "GET",
        },
        {
          url: `${DEFAULT_BASE_URL}/sandboxes/${record.id}/volumes/${ATT_ID_2}`,
          method: "DELETE",
        },
      ]);
    });

    it("should strictly parse persistent option and never coerce string 'false' to true", async () => {
      const provider = miosa({ apiKey: API_KEY });
      for (const [input, expected] of [
        ["false", false],
        ["FALSE", false],
        ["0", false],
        [false, false],
        ["true", true],
        [" TRUE ", true],
        [true, true],
      ] as const) {
        fetchMock.mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));
        await provider.instances.create({ persistent: input } as never);
        expect(requestBody(fetchMock).persistent).toBe(expected);
      }
    });

    it("should not fall through to config.runtimeProfile or env when options.runtime is unknown", async () => {
      process.env.MIOSA_SANDBOX_RUNTIME_PROFILE = "soma";
      fetchMock
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201))
        .mockResolvedValueOnce(jsonResponse(sandboxRecord(), 201));

      const provider = miosa({ apiKey: API_KEY, runtimeProfile: "soma" });
      await provider.instances.create({ runtime: "firecrackr" } as never);
      expect(requestBody(fetchMock)).not.toHaveProperty("runtime_profile");

      await provider.instances.create({ runtime: "node" });
      expect(requestBody(fetchMock)).not.toHaveProperty("runtime_profile");
    });
  });

  describe("streaming filesystem throughput on regional runner and host transfer", () => {
    it("should stream large writeFile (>1 MiB) via pooled client.filesystem.upload, readFile via download, and clear streamed path on remove", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000030";
      const bigPayload = "A".repeat(1024 * 1024 + 64);

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai/",
        data: sandboxRecord({ id: runnerSandboxId }),
      });
      runnerSpies.fsUpload.mockResolvedValueOnce({ route: "raw" });
      runnerSpies.fsDownload.mockResolvedValueOnce(
        new TextEncoder().encode(bigPayload),
      );
      runnerSpies.fsRemove.mockResolvedValueOnce({});

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile("/workspace/sweep-16m.bin", bigPayload);
      const readBack = await sandbox.filesystem.readFile(
        "/workspace/sweep-16m.bin",
      );
      await sandbox.filesystem.remove("/workspace/sweep-16m.bin");

      expect(readBack).toBe(bigPayload);
      expect(runnerSpies.fsUpload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/sweep-16m.bin",
        bigPayload,
        {
          filename: "sweep-16m.bin",
          contentLength: Buffer.byteLength(bigPayload, "utf8"),
        },
      );
      expect(runnerSpies.fsDownload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/sweep-16m.bin",
      );
      expect(runnerSpies.fsWrite).not.toHaveBeenCalled();
      expect(runnerSpies.fsRead).not.toHaveBeenCalled();
      expect(runnerSpies.fsRemove).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/sweep-16m.bin",
        true,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall over to pooled client.filesystem.download when client.filesystem.read refuses too_large", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000031";
      const hugePayload = "B".repeat(5 * 1024 * 1024);

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id: runnerSandboxId }),
      });
      runnerSpies.fsRead.mockResolvedValueOnce({ refusal: "too_large" });
      runnerSpies.fsDownload.mockResolvedValueOnce(
        new TextEncoder().encode(hugePayload),
      );

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      const content = await sandbox.filesystem.readFile("/workspace/from-cmd.bin");
      expect(content).toBe(hugePayload);
      expect(runnerSpies.fsRead).toHaveBeenCalledTimes(1);
      expect(runnerSpies.fsDownload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/from-cmd.bin",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall back to client.filesystem.write when client.filesystem.upload answers 404", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000033";
      const bigPayload = "D".repeat(1024 * 1024 + 8);

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id: runnerSandboxId }),
      });
      runnerSpies.fsUpload.mockRejectedValueOnce(
        Object.assign(new Error("not_found"), { status: 404 }),
      );
      runnerSpies.fsWrite.mockResolvedValueOnce({});

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile("/workspace/legacy.bin", bigPayload);
      expect(runnerSpies.fsWrite).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/legacy.bin",
        bigPayload,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should propagate non-404/405 upload errors instead of falling back to fs.write", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000035";
      const bigPayload = "E".repeat(1024 * 1024 + 16);

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id: runnerSandboxId }),
      });
      runnerSpies.fsUpload.mockRejectedValueOnce(
        Object.assign(new Error("runner request failed with 421 misdirected"), {
          status: 421,
          code: "misdirected",
        }),
      );

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await expect(
        sandbox.filesystem.writeFile("/workspace/secret.bin", bigPayload),
      ).rejects.toThrow(/421/);
      expect(runnerSpies.fsWrite).not.toHaveBeenCalled();
    });

    it("should follow account-API 307 host-transfer downloads and 421 USE_HOST_TRANSFER_URL writes", async () => {
      const record = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000034",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: "send file bytes to the host",
              code: "USE_HOST_TRANSFER_URL",
            },
            421,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            url: "https://host-01.miosa.ai/_host/v1/machine-files/signed-put",
            method: "PUT",
            headers: {},
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(
          new Response(null, {
            status: 307,
            headers: {
              location:
                "https://host-01.miosa.ai/_host/v1/machine-files/signed-get",
            },
          }),
        )
        .mockResolvedValueOnce(new Response("edge-payload", { status: 200 }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile("/workspace/edge.txt", "edge-payload");
      const content = await sandbox.filesystem.readFile("/workspace/edge.txt");

      expect(content).toBe("edge-payload");
      const transferReq = fetchMock.mock.calls[2] as [string, RequestInit];
      expect(transferReq[0]).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/files/transfer-url`,
      );
      expect(JSON.parse(String(transferReq[1].body))).toMatchObject({
        path: "/workspace/edge.txt",
        bytes: 12,
      });
      const putReq = fetchMock.mock.calls[3] as [string, RequestInit];
      expect(putReq[0]).toBe(
        "https://host-01.miosa.ai/_host/v1/machine-files/signed-put",
      );
      expect(putReq[1].method).toBe("PUT");
      expect(putReq[1].body).toBe("edge-payload");

      const getRedirectReq = fetchMock.mock.calls[5] as [string, RequestInit];
      expect(getRedirectReq[0]).toBe(
        "https://host-01.miosa.ai/_host/v1/machine-files/signed-get",
      );
      expect(getRedirectReq[1].headers).toBeUndefined();
    });

    it("should unwrap MIOSA { data } envelopes from /files/transfer-url on 421 USE_HOST_TRANSFER_URL writes", async () => {
      const record = sandboxRecord({
        id: "a1b2c3d4-0000-0000-0000-000000000036",
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(record, 201))
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: "send file bytes to the host",
              code: "USE_HOST_TRANSFER_URL",
            },
            421,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: {
              url: "https://host-02.miosa.ai/_host/v1/machine-files/signed-put-wrapped",
              method: "PUT",
              headers: { "x-transfer-token": "signed-tok" },
            },
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 200 }));

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile(
        "/workspace/wrapped-edge.txt",
        "wrapped-payload",
      );

      const transferReq = fetchMock.mock.calls[2] as [string, RequestInit];
      expect(transferReq[0]).toBe(
        `${DEFAULT_BASE_URL}/sandboxes/${record.id}/files/transfer-url`,
      );
      expect(JSON.parse(String(transferReq[1].body))).toMatchObject({
        path: "/workspace/wrapped-edge.txt",
        bytes: 15,
      });

      const putReq = fetchMock.mock.calls[3] as [string, RequestInit];
      expect(putReq[0]).toBe(
        "https://host-02.miosa.ai/_host/v1/machine-files/signed-put-wrapped",
      );
      expect(putReq[1].method).toBe("PUT");
      expect(putReq[1].headers).toEqual({ "x-transfer-token": "signed-tok" });
      expect(putReq[1].body).toBe("wrapped-payload");
    });

    it("should prefer pooled client.filesystem.upload and download for >1 MiB transfers", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000037";
      const bigPayload = "P".repeat(1024 * 1024 + 128);
      runnerSpies.fsUpload.mockResolvedValueOnce({ route: "raw" });
      runnerSpies.fsDownload.mockResolvedValueOnce(
        new TextEncoder().encode(bigPayload),
      );

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id: runnerSandboxId }),
      });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile("/workspace/pooled-16m.bin", bigPayload);
      const readBack = await sandbox.filesystem.readFile(
        "/workspace/pooled-16m.bin",
      );

      expect(readBack).toBe(bigPayload);
      expect(runnerSpies.fsUpload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/pooled-16m.bin",
        bigPayload,
        {
          filename: "pooled-16m.bin",
          contentLength: Buffer.byteLength(bigPayload, "utf8"),
        },
      );
      expect(runnerSpies.fsDownload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/pooled-16m.bin",
      );
      expect(runnerSpies.fsWrite).not.toHaveBeenCalled();
      expect(runnerSpies.fsRead).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("should fall back to pooled download on too_large refusal and to fs.write on 404 upload", async () => {
      delete process.env.MIOSA_RUNNER_MODE;
      const runnerSandboxId = "31b2c3d4-0000-0000-0000-000000000038";
      const bigPayload = "Q".repeat(1024 * 1024 + 32);
      runnerSpies.fsUpload.mockRejectedValueOnce(
        Object.assign(new Error("not_found"), { status: 404 }),
      );
      runnerSpies.fsDownload.mockResolvedValueOnce(
        new TextEncoder().encode("streamed-back"),
      );

      runnerSpies.createSandbox.mockResolvedValueOnce({
        id: runnerSandboxId,
        runnerUrl: "https://3.run-us.miosa.ai",
        data: sandboxRecord({ id: runnerSandboxId }),
      });
      runnerSpies.fsWrite.mockResolvedValueOnce({});
      runnerSpies.fsRead.mockResolvedValueOnce({ refusal: "too_large" });

      const provider = miosa({ apiKey: API_KEY });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile("/workspace/fallback.bin", bigPayload);
      expect(runnerSpies.fsWrite).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/fallback.bin",
        bigPayload,
      );

      const content = await sandbox.filesystem.readFile("/workspace/large-read.bin");
      expect(content).toBe("streamed-back");
      expect(runnerSpies.fsDownload).toHaveBeenCalledWith(
        runnerSandboxId,
        "/workspace/large-read.bin",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
