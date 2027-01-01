/**
 * The operating system on the command line: `--os` on create, run, quote and options,
 * and the Sandboxes routing rule's `settings set --os` (the OS a create that
 * names none boots). macOS places only on providers that boot it; `--size`
 * picks a Mac size, and none boots each provider's smallest Mac (docs/reference/os.md).
 */

export const OS_HELP = 'operating system: linux or macos (Apple silicon: places only on providers that boot macOS; --size picks a Mac size, large and up, and no --size boots each provider\'s smallest Mac; no raw resources); default: your org\'s Sandboxes OS rule, Linux unless set';

/** `--os` as the API's `os`; anything else is refused before a request. */
export function parseOs(value: string | undefined, flag = '--os'): 'linux' | 'macos' | undefined {
  if (value === undefined) return undefined;
  const os = value.trim().toLowerCase();
  if (os === 'linux' || os === 'macos') return os;
  throw new Error(`${flag} must be linux or macos, not ${JSON.stringify(value)}.`);
}
