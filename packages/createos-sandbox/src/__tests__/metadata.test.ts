// `createosSandboxMetadata` (the package's ./metadata entry) must answer exactly as the full
// adapter does, and must not import the provider's SDK or cycle back to ./index.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createosSandbox } from "../index";
import { createosSandboxMetadata } from "../metadata";

const SIZE_CLASSES = ["xs", "sm", "md", "lg", "xl", "2xl", "3xl"] as const;
const CONFIGS: Record<string, unknown>[] = [{}, { apiKey: "k", shape: "s-2vcpu-4gb" }];

function declarations(
  build: (config: never) => {
    name: string;
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    sandbox?: { lifetime?: unknown; pause?: unknown; concurrentCommands?: unknown; ociImages?: unknown; docker?: unknown; commandLimit?: unknown };
    snapshot?: { capabilities?: unknown };
  },
  config: Record<string, unknown>,
) {
  const read = (f: () => unknown) => {
    try {
      return JSON.parse(JSON.stringify(f() ?? null)) as unknown;
    } catch (error) {
      return { throws: (error as Error).message };
    }
  };
  const built = build(config as never);
  return {
    name: built.name,
    sizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))])),
    restoreSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { snapshotId: "snap" } as never))])),
    customDiskSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { ephemeralDiskMb: 30720 } as never))])),
    conflictSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { shape: "s-1vcpu-1gb" } as never))])),
    regions: read(() => built.regions?.support()),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    concurrentCommands: read(() => built.sandbox?.concurrentCommands),
    ociImages: read(() => built.sandbox?.ociImages),
    docker: read(() => built.sandbox?.docker),
    commandLimit: read(() => built.sandbox?.commandLimit),
    snapshot: read(() => built.snapshot?.capabilities),
  };
}

describe("createosSandboxMetadata", () => {
  it.each(CONFIGS)("answers like the full adapter for %j", (config) => {
    expect(declarations(createosSandboxMetadata as never, config)).toEqual(declarations(createosSandbox as never, config));
  });

  it("declares its command limit", () => {
    const expected = { unknown: true, defaultMs: 60_000 };
    expect(createosSandboxMetadata().sandbox.commandLimit).toEqual(expected);
    expect(createosSandbox({} as never).sandbox.commandLimit).toEqual(expected);
  });

  it("imports no provider SDK and does not cycle back to ./index", () => {
    const source = readFileSync(join(__dirname, "../metadata.ts"), "utf8");
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !["@computesdk/provider", "computesdk"].includes(s))).toEqual([]);
  });
});
