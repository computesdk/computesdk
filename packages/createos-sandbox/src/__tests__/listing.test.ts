import { afterEach, expect, it, vi } from "vitest";
import { CreateosSandboxClient, SnapshotsApi, type Sandbox } from "@nodeops-createos/sandbox";
import { createosSandbox } from "../index.js";

const provider = createosSandbox({ apiKey: "test", baseUrl: "https://createos.test" });

afterEach(() => {
  vi.restoreAllMocks();
});

it("instances.list omits the SDK limit so every page is walked", async () => {
  const listSandboxes = vi.spyOn(CreateosSandboxClient.prototype, "listSandboxes")
    .mockResolvedValue([{ id: "sb-1" }, { id: "sb-2" }] as unknown as Sandbox[]);
  const instances = await provider.instances.list();
  expect(instances.map((i) => i.instanceId)).toEqual(["sb-1", "sb-2"]);
  expect(listSandboxes.mock.calls[0]).toHaveLength(0);
});

it("snapshot.list omits the SDK limit when enumerating paused forks", async () => {
  vi.spyOn(SnapshotsApi.prototype, "list").mockResolvedValue([]);
  const listSandboxes = vi.spyOn(CreateosSandboxClient.prototype, "listSandboxes")
    .mockResolvedValue([] as unknown as Sandbox[]);
  await provider.snapshot!.list();
  expect(listSandboxes.mock.calls[0]).toHaveLength(0);
});
