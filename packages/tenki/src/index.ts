/**
 * @deprecated `@computesdk/tenki` is deprecated. Import from `@computesdk/luxor` instead.
 */
import { createLuxorProvider, luxor as currentLuxor } from "@computesdk/luxor";
import type { LuxorConfig } from "@computesdk/luxor";

export * from "@computesdk/luxor";
export { luxorMetadata, tenkiMetadata } from "./metadata";

/** @deprecated Import `luxor` from `@computesdk/luxor`, where the provider id is "luxor" instead of "tenki". */
export const luxor: typeof currentLuxor = createLuxorProvider("tenki");

/** @deprecated Import `luxor` from `@computesdk/luxor`, where the provider id is "luxor" instead of "tenki". */
export const tenki: typeof currentLuxor = luxor;

/** @deprecated Import `LuxorConfig` from `@computesdk/luxor`. */
export type TenkiConfig = LuxorConfig;

export default luxor;
