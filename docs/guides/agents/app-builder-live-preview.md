---
description: Build a prompt-to-app builder where Claude writes a web app and a ComputeSDK sandbox serves it at a live preview URL.
---

# Build an app with a live preview

This guide builds a small app builder. Describe an app, Claude writes the files,
and a sandbox serves them at a URL you can open or share. Then type changes:
Claude edits the files, and the preview updates when you refresh.

Source: [`examples/app-builder-live-preview`](https://github.com/computesdk/computesdk/tree/main/examples/app-builder-live-preview)

## How it works

1. Create a sandbox and start a static file server on port 3000 in the
   background.
2. Ask Claude for the app as structured output: a list of `{ path, content }`
   files plus a one-line summary.
3. Write the files into the sandbox and print the URL from
   `sandbox.getUrl({ port: 3000 })`.
4. Read a change request from the terminal, send it with the current files, and
   repeat. An empty line ends the session and destroys the sandbox.

## Setup

Follow [Run any example](README.md#run-any-example) with
`examples/app-builder-live-preview`. The `.env` needs:

| Variable | Where to get it |
| --- | --- |
| `COMPUTE_API_KEY` | [ComputeSDK dashboard](https://platform.computesdk.com) → Settings → API keys |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com) |
| `COMPUTE_PROVIDER` | Optional; choose a provider that supports public port URLs |

The sandbox image needs `python3` for the file server. Preview URLs depend on
the provider; see [Preview an application](../previews.md).

## Start the preview server

```typescript
await sandbox.runCommand(`python3 -m http.server ${PORT} --bind 0.0.0.0 --directory ${SITE_DIR}`, {
  background: true,
});
```

The server starts once and stays up for the whole session. It reads files from
disk on each request, so writing new files is enough to update the preview.
Bind to `0.0.0.0`; a server on `localhost` can't be reached through the
preview URL.

## Ask Claude for files

```typescript
const AppFiles = z.object({
  files: z
    .array(z.object({ path: z.string(), content: z.string() }))
    .describe('Every file of the app, complete. Unchanged files may be omitted on edits.'),
  summary: z.string().describe('One sentence describing what changed'),
});

const response = await client.beta.messages.parse({
  model: 'claude-opus-5-5',
  max_tokens: 16000,
  betas: ['server-side-fallback-2026-07-01'],
  fallbacks: 'default',
  system: SYSTEM,
  messages,
  output_config: { format: betaZodOutputFormat(AppFiles) },
});
const app = response.parsed_output;
```

Structured output guarantees JSON in the shape of `AppFiles`, so there's no
parsing of code blocks out of prose. The system prompt limits Claude to static
HTML, CSS and JavaScript with relative paths, so nothing needs a build step and
the app works under any preview URL prefix.

## Write files safely

```typescript
function safePath(siteDir: string, path: string): string {
  const clean = path.replace(/^\/+/, '');
  if (!clean || clean.split('/').some((part) => part === '..')) throw new Error(`Rejected file path: ${path}`);
  return `${siteDir}/${clean}`;
}
```

File paths come from the model, so keep them inside the site directory. The
sandbox limits the damage a bad path can do, but a stray path could still
overwrite the server or your other files.

## Keep the edit loop small

```typescript
const messages: Anthropic.MessageParam[] = [
  ...turns.flatMap(({ request, summary }) => [
    { role: 'user', content: request },
    { role: 'assistant', content: summary },
  ]),
  { role: 'user', content: current.size ? `Current files:\n${filesBlock}\n\nChange request: ${request}` : request },
];
```

Earlier turns keep only the request and Claude's one-line summary. Only the
latest turn carries the current files. The prompt stays about the size of the
app instead of growing with every version.

## Run it

```bash
pnpm start
pnpm start "A pomodoro timer with a dark theme and keyboard shortcuts"
```

Open the `Preview:` URL, then try a change such as "add a reset button" and
refresh. Press Enter on an empty line to finish.

## Adapt it

- **Framework apps:** allow `package.json`, run `npm install` and
  `npm run dev -- --host 0.0.0.0` in the background, and wait for the port
  before printing the URL.
- **A web UI:** expose the same loop from an API route and show the preview URL
  in an `<iframe>`. Store `sandbox.sandboxId` per user and reconnect with
  `compute.instances.getById()`.
- **Self-repair:** after writing files, fetch the preview or run a headless
  browser check in the sandbox. Feed any errors back to Claude before showing
  the URL.
