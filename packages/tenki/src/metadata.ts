/**
 * @deprecated `@computesdk/tenki/metadata` is deprecated. Import from `@computesdk/luxor/metadata` instead.
 */
import { luxorMetadata as currentMetadata } from "@computesdk/luxor/metadata";
import type { LuxorConfig } from "@computesdk/luxor/metadata";

export * from "@computesdk/luxor/metadata";

/** @deprecated Import `luxorMetadata` from `@computesdk/luxor/metadata`, where the provider id is "luxor" instead of "tenki". */
export function luxorMetadata(config: LuxorConfig = {}): ReturnType<typeof currentMetadata> {
  return { ...currentMetadata(config), name: "tenki" };
}

/** @deprecated Import `luxorMetadata` from `@computesdk/luxor/metadata`, where the provider id is "luxor" instead of "tenki". */
export const tenkiMetadata = luxorMetadata;

/** @deprecated Import `LuxorConfig` from `@computesdk/luxor/metadata`. */
export type TenkiConfig = LuxorConfig;
