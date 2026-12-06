# Instance (interface)

## Overview

Methods available for interacting with a compute sandbox instance. Exported as the `InstanceInterface` type (`Instance` internally).

> **Deprecated alias:** the `Sandbox` / `SandboxInterface` type names still work as aliases for `InstanceInterface`.

<br/>
<br/>

---

## `runCommand(command, options?)`

Execute shell commands in the sandbox with full control over execution environment.

**Parameters:**

- `command` (string, required): The shell command to execute as a single string
- `options` (RunCommandOptions, optional): Execution options
  - `cwd` (string, optional): Working directory for command execution
  - `env` (Record<string, string>, optional): Environment variables to set
  - `timeout` (number, optional): Command timeout in milliseconds
  - `background` (boolean, optional): Run command in background without waiting for completion
  - `onStdout` ((data: string) => void, optional): Callback invoked with stdout chunks as the command runs
  - `onStderr` ((data: string) => void, optional): Callback invoked with stderr chunks as the command runs

**Returns:** `Promise<CommandResult>` - Command execution result with output streams, exit code, and duration

**CommandResult interface:**
- `stdout` (string): Standard output from the command
- `stderr` (string): Standard error output from the command
- `exitCode` (number): Exit code (0 for success, non-zero for errors)
- `durationMs` (number): Command execution duration in milliseconds

**Examples:**

```typescript
// Simple command execution
const result = await sandbox.runCommand('ls -la');
console.log(result.stdout);      // Directory listing
console.log(result.exitCode);    // 0
console.log(result.durationMs);  // 45

// Command with working directory
const result = await sandbox.runCommand('npm install', {
  cwd: '/app'
});
console.log(result.stdout);

// Command with environment variables
const result = await sandbox.runCommand('node server.js', {
  env: { 
    NODE_ENV: 'production',
    PORT: '3000'
  }
});

// Background command execution
const result = await sandbox.runCommand('npm run dev', {
  background: true
});
// Command runs in background, result returns immediately

// Combined options
const result = await sandbox.runCommand('python script.py', {
  cwd: '/app/scripts',
  env: { DEBUG: 'true' },
  timeout: 30000
});

// Stream output as it arrives
const result = await sandbox.runCommand('npm install', {
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
// Callbacks fire incrementally during execution;
// the resolved `result` still contains the full stdout/stderr.

// Error handling with exit codes
const result = await sandbox.runCommand('grep pattern file.txt');
if (result.exitCode !== 0) {
  console.error('Command failed:', result.stderr);
} else {
  console.log('Match found:', result.stdout);
}

// Multi-command execution (use shell operators)
const result = await sandbox.runCommand('cd /app && npm install && npm test');

// Command with shell pipes and redirects
const result = await sandbox.runCommand('cat data.txt | grep "error" | wc -l');
```

**Notes:**
- Commands are executed as a single string, not as separate command + arguments arrays
- Use shell operators (`&&`, `||`, `|`, etc.) within the command string for complex operations
- Non-zero exit codes indicate command failure but do not throw errors - check `exitCode` in the result
- Background commands return immediately with `exitCode: 0` without waiting for completion
- The command runs in a shell context, so all shell features (pipes, redirects, etc.) are available
- Passing `onStdout` / `onStderr` enables incremental streaming of command output. The returned `CommandResult` still contains the complete `stdout` and `stderr` once the command finishes
- Streaming callbacks cannot be combined with `background: true` — doing so throws
- Available on all sandbox instances regardless of provider

### Streaming output with `onStdout` / `onStderr`

By default `runCommand` buffers all output and only resolves once the command
finishes. Pass `onStdout` and/or `onStderr` to receive output **incrementally** as the
command runs — useful for long-running commands (installs, builds, dev servers) where
you want to surface progress instead of waiting for completion.

Both are optional callbacks with the signature `(data: string) => void`. Each fires
once per output chunk delivered as the command streams, in order, while the command
executes.

```typescript
// Forward live output to the local console
const result = await sandbox.runCommand('npm install', {
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

// The resolved result still contains the COMPLETE output
console.log(result.exitCode);          // 0
console.log(result.stdout.length);     // full stdout, same as without callbacks
```

Accumulate streamed chunks yourself, e.g. to push progress to a UI:

```typescript
const lines: string[] = [];
await sandbox.runCommand('python train.py', {
  onStdout: (chunk) => {
    lines.push(chunk);
    sendToClient(chunk);   // stream to a websocket, log drain, etc.
  },
});
```

**Behavior:**

- **The callbacks are additive, not a replacement.** The returned `CommandResult`
  still contains the full `stdout` and `stderr` once the command finishes, regardless
  of whether you passed callbacks.
- **Chunk boundaries are not guaranteed.** A chunk may contain a partial line, multiple
  lines, or a mix — do not assume one callback invocation equals one line. Buffer and
  split on `\n` yourself if you need line-by-line handling.
- **Runtime selection is capability-specific:** provider-native streaming first,
  then the POSIX shell fallback. The in-sandbox daemon is used only with provider
  config `processRuntime: 'daemond'`, and native hooks still take precedence.
  Shell streaming on instances whose execs share no state falls back to one plain
  execution, delivering output at completion rather than incrementally.
- **Cannot be combined with `background: true`.** Passing streaming callbacks together
  with `background: true` throws, since a backgrounded command returns immediately and
  has no output to stream.

<br/>
<br/>

---

## `startProcess(command, options?)`

Start an interactive long-running process. Unlike
`runCommand`, this returns immediately with a handle while the process keeps
running — the handle lets you write to its stdin, poll its status, and wait for
or kill it.

**Parameters:**
- `command` (string): Shell command to run; native providers may use their own shell invocation
- `options` (StartProcessOptions, optional):
  - `cwd` (string): Working directory
  - `env` (Record<string, string>): Environment variables
  - `stdin` (boolean): Open a writable stdin pipe (default `false`)
  - `onStdout` / `onStderr` ((chunk: string) => void): Streamed output callbacks
  - `onExit` ((result: { exitCode: number | null; signal: string | null }) => void): Fires once when the process exits
  - `pollIntervalMs` (number): Daemond status-polling fallback interval (default 500 ms); the shell tier uses in-instance long-polls instead

**Returns:** `Promise<ProcessHandle>`

```ts
interface ProcessHandle {
  readonly pid: number | null;
  readonly jobId: string;
  /** Write to stdin. Rejects if not started with `stdin: true` or exited. */
  write(data: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  /** Current snapshot (status, exitCode, signal, buffered stdout/stderr). */
  status(): Promise<ProcessStatus>;
  /** Resolve when the process exits; rejects if `timeout` elapses first. */
  wait(options?: { timeout?: number }): Promise<CommandResult & { signal: string | null }>;
  kill(signal?: string): Promise<void>;
}

interface ProcessStatus {
  status: 'running' | 'exited';
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}
```

```ts
const proc = await sandbox.startProcess(
  `node -e 'process.stdin.on("data", d => process.stdout.write("echo:" + d))'`,
  { stdin: true, onStdout: (chunk) => process.stdout.write(chunk) }
);
await proc.write('hello\n');           // prints "echo:hello"
const snapshot = await proc.status();  // { status: 'running', stdout: 'echo:hello\n', ... }
await proc.kill();
const result = await proc.wait();      // { exitCode: -1, signal: 'SIGTERM', ... }
```

**Behavior:**

- Provider-native `startProcess` wins. Otherwise the default shell tier uses
  plain provider execs, `nohup setsid`, process groups, stdin FIFOs, and durable
  framed logs under `${TMPDIR:-/tmp}/.computesdk/jobs/<jobId>/`. No Node installation,
  daemon download, or routable port is needed.
- Inspect `sandbox.processRuntime`, e.g. `{ streaming: 'native', processes: 'shell' }`.
  `sandbox.attachProcess(jobId, options?)` reattaches to a shell-tier job from a new
  client; output is replayed from the start of its log. Use `stdin: true` to write
  to a job originally started with stdin enabled. Native/daemon reattachment is not
  implemented by this method.
- Shell callbacks come from incremental log reads, not necessarily the command's
  write boundaries. Each handle keeps up to 4 Mi characters per stream, retaining
  the tail with `truncated: true` when exceeded; the on-instance log remains available
  until cleanup. Job directories are removed 10 minutes after exit (60 seconds after kill).
- Shell `kill()` signals the whole process group. A streaming `runCommand` timeout
  uses an in-instance watchdog (exit code 124), even if the client disconnects.
  `handle.wait({ timeout })` only bounds waiting; it does not kill the process.
- The shell tier requires POSIX tools including `sh`, `setsid`, `mkfifo`, `kill`,
  `cat`, `dd`, `wc`, `tail`, `head`, `base64`, `mkdir`, `rm`, `mv`, and `sleep`.
  Missing tools raise `ShellProcessUnsupportedError`. Instances without shared
  filesystem/process state between execs raise `ShellStateNotPersistentError`
  on `startProcess` before executing the user's command.
- To opt into daemond, configure the provider, e.g.
  `e2b({ processRuntime: 'daemond' })`. This tier needs Node or an image it can
  bootstrap Node into. Its callbacks use buffered status snapshots, with SSE
  when reachable and polling otherwise; each stream retains a 4-MiB tail and
  exited processes remain retrievable for 10 minutes. These are daemon-specific
  requirements, not the default process contract.

<br/>
<br/>

---

## Lifecycle

### `pause()` / `resume()`

Optional native operations. Check `typeof sandbox.pause === 'function'` and read
`provider.instances.pause` on the direct provider before creation:

- `memory`: whether running processes and memory survive pause/resume. `false`
  means a filesystem-preserving stop/start, not process suspension.
- `createOptions`: options the instance needs to be pausable (for example
  `{ persistent: true }` on Vercel or `{ ephemeral: false }` on Archil/Upstash).

```typescript
const requirements = provider.instances.pause?.createOptions;
const sandbox = await provider.instances.create({ ...requirements });
if (sandbox.pause && sandbox.resume) {
  await sandbox.pause();
  await sandbox.resume();
}
```

Do not use `destroy()` as pause: destruction is cleanup, not a reversible operation.
Some providers expose the methods on all handles but reject an incompatible backend
or execution mode; apply the declared requirements and check the provider page.

### `extendLifetime(ms)` and timeouts

`extendLifetime` is optional and keeps the instance alive for `ms` more **from now**,
within the provider's limit; it is not an increment added to the previous deadline.
The direct provider's `instances.lifetime`, when declared, contains `defaultMs`
(when create sets no timeout), `maxMs` (absent means no declared bound), and
`extendable` (whether the instance method exists). Providers need not publish this
descriptor; its absence is not a promise of unlimited lifetime or extension support.

```typescript
if (sandbox.extendLifetime) await sandbox.extendLifetime(60_000);
```

`instances.create({ timeout })` configures the provider's lifetime/idle policy;
`runCommand(command, { timeout })` bounds a command; `process.wait({ timeout })`
only bounds the caller's wait. All SDK values here are milliseconds. Native options
may use other units. Auto-delete, auto-stop, and auto-pause are not interchangeable:
see the provider page, and always destroy resources when finished.

### Snapshots and forks

Snapshots belong to the provider, not the instance: use
`provider.snapshot.create(sandbox.instanceId)` and restore with
`provider.instances.create({ snapshotId })`. Read the source's required create
options and the snapshot's scope/memory/source semantics **before** capture.
There is no universal `sandbox.fork()` method: independent forks are new instances
restored from the same snapshot only where the provider supports that behavior.
See [snapshot capabilities and safe cleanup](./compute.md#snapshot-capabilities).

---

## `getInfo()`

Get information about the sandbox including status, provider, and metadata.

**Parameters:** None

**Returns:** `Promise<InstanceInfo>` - Sandbox information including status and configuration

**InstanceInfo interface:**
- `id` (string): Unique identifier for the sandbox
- `provider` (string): Provider hosting the sandbox (e.g., 'e2b', 'modal', 'docker')
- `status` (string): Current sandbox status ('running' | 'stopped' | 'error')
- `createdAt` (Date): Timestamp when the sandbox was created
- `timeout` (number): Execution timeout in milliseconds
- `metadata` (Record<string, any>, optional): Additional provider-specific metadata

**Examples:**

```typescript
// Basic usage - inspect sandbox info
const info = await sandbox.getInfo();
console.log(info.id);         // "sb_abc123..."
console.log(info.provider);   // "e2b"
console.log(info.status);     // "running"

// Check sandbox status
const info = await sandbox.getInfo();
if (info.status === 'running') {
  console.log('Sandbox is active');
  await sandbox.runCommand('echo "Hello"');
} else {
  console.log('Sandbox is not available');
}

// Access provider info
const info = await sandbox.getInfo();
console.log(`Running on ${info.provider}`);
console.log(`Created: ${info.createdAt.toISOString()}`);
console.log(`Timeout: ${info.timeout}ms`);

// Full info inspection for debugging
const info = await sandbox.getInfo();
console.log('Sandbox Information:');
console.log(`  ID: ${info.id}`);
console.log(`  Provider: ${info.provider}`);
console.log(`  Status: ${info.status}`);
console.log(`  Created: ${info.createdAt}`);
console.log(`  Timeout: ${info.timeout}ms`);
if (info.metadata) {
  console.log(`  Metadata:`, info.metadata);
}
```

**Notes:**
- Returns information about the sandbox's current state and configuration
- May return locally cached information depending on provider implementation
- The `metadata` field contains any custom metadata set during sandbox creation
- Available on all sandbox instances regardless of provider

<br/>
<br/>

---

## `getUrl(options)`

Get a publicly accessible URL for accessing services running on a specific port in the sandbox.

**Parameters:**

- `options` (object, required): URL configuration options
  - `port` (number, required): Port number where the service is running in the sandbox
  - `protocol` (string, optional): Protocol to use ('http' | 'https'). Defaults to 'https'

**Returns:** `Promise<string>` - Publicly accessible URL for the specified port

**Examples:**

```typescript
// Access web server on port 3000
const url = await sandbox.getUrl({ port: 3000 });
console.log(url);  // "https://sandbox-123-3000.preview.computesdk.com"

// Use URL to make HTTP request
const url = await sandbox.getUrl({ port: 8080 });
const response = await fetch(url);
console.log(await response.text());

// Specify HTTP protocol
const url = await sandbox.getUrl({ 
  port: 5000, 
  protocol: 'http' 
});
console.log(url);  // "http://sandbox-123-5000.preview.computesdk.com"

// Multiple services on different ports
const apiUrl = await sandbox.getUrl({ port: 3000 });
const wsUrl = await sandbox.getUrl({ port: 8080 });
console.log('API:', apiUrl);
console.log('WebSocket:', wsUrl);

// Start server and get URL
await sandbox.runCommand('npm start', { background: true });
await new Promise(resolve => setTimeout(resolve, 2000)); // Wait for server
const url = await sandbox.getUrl({ port: 3000 });
console.log(`Server running at: ${url}`);

// Error case - accessing URL before service is ready
const url = await sandbox.getUrl({ port: 3000 });
try {
  const response = await fetch(url);
  console.log('Server is ready:', response.status);
} catch (error) {
  console.error('Service not running on port 3000 yet');
  // Wait and retry, or start the service first
}
```

**Notes:**
- Returns a publicly accessible URL that routes to the specified port in your sandbox
- Whether a network call is needed depends on the provider — some construct the URL synchronously from the sandbox host (e.g. E2B), while others resolve it via an API call (e.g. Modal tunnels, Daytona preview links). Always `await` the result
- The service must be running on the specified port for the URL to be accessible

<br/>
<br/>

---

## `sandbox.filesystem`

ComputeSDK provides filesystem operations for managing files and directories within sandboxes. All filesystem operations are accessed through the `sandbox.filesystem` object.

### `filesystem.readFile(path)`

Read the contents of a file from the sandbox filesystem.

**Parameters:**

- `path` (string, required): Absolute path to the file to read within the sandbox

**Returns:** `Promise<string>` - File contents as UTF-8 encoded string

**Examples:**

```typescript
// Basic file reading
const content = await sandbox.filesystem.readFile('/app/config.txt');
console.log(content);  // "port=3000\nhost=localhost"

// Read a JSON file
const jsonContent = await sandbox.filesystem.readFile('/app/package.json');
const packageData = JSON.parse(jsonContent);
console.log(packageData.name);     // "my-app"
console.log(packageData.version);  // "1.0.0"

// Read configuration files
const envContent = await sandbox.filesystem.readFile('/app/.env');
console.log(envContent);  // "API_KEY=secret\nDEBUG=true"

// Error handling for non-existent files
try {
  const content = await sandbox.filesystem.readFile('/nonexistent.txt');
} catch (error) {
  console.error('Failed to read file:', error.message);
  // "Failed to read file: File not found: /nonexistent.txt"
}

// Check existence before reading
const filePath = '/app/optional-config.json';
if (await sandbox.filesystem.exists(filePath)) {
  const content = await sandbox.filesystem.readFile(filePath);
  console.log('Config loaded:', content);
} else {
  console.log('Config file not found, using defaults');
}

// Read after writing
await sandbox.filesystem.writeFile('/app/output.txt', 'Hello, World!');
const content = await sandbox.filesystem.readFile('/app/output.txt');
console.log(content);  // "Hello, World!"

// Read code files
const scriptContent = await sandbox.filesystem.readFile('/app/server.js');
console.log(scriptContent);  // "const express = require('express');\n..."

// Read markdown files
const readme = await sandbox.filesystem.readFile('/app/README.md');
console.log(readme);  // "# My Project\n\nDescription..."
```

**Notes:**
- Always returns UTF-8 encoded strings
- Throws an error if the file does not exist
- Requires absolute paths (paths should start with `/`)
- No encoding options available - always returns UTF-8

<br/>
<br/>

---

### `filesystem.writeFile(path, content)`

Write content to a file in the sandbox filesystem, creating the file if it doesn't exist.

**Parameters:**

- `path` (string, required): Absolute path where the file should be written
- `content` (string, required): Content to write to the file as UTF-8 text

**Returns:** `Promise<void>` - Resolves when the file is successfully written

**Examples:**

```typescript
// Basic file writing
await sandbox.filesystem.writeFile('/app/config.txt', 'port=3000\nhost=localhost');
console.log('File written successfully');

// Write JSON data
const data = { name: 'my-app', version: '1.0.0' };
await sandbox.filesystem.writeFile('/app/package.json', JSON.stringify(data, null, 2));

// Write configuration files
const envContent = 'API_KEY=secret\nDEBUG=true\nPORT=3000';
await sandbox.filesystem.writeFile('/app/.env', envContent);

// Overwrite existing files
await sandbox.filesystem.writeFile('/app/log.txt', 'First entry');
await sandbox.filesystem.writeFile('/app/log.txt', 'Second entry');
const content = await sandbox.filesystem.readFile('/app/log.txt');
console.log(content);  // "Second entry" (first entry was overwritten)

// Error handling
try {
  await sandbox.filesystem.writeFile('/app/data.json', JSON.stringify({ key: 'value' }));
  console.log('File created successfully');
} catch (error) {
  console.error('Failed to write file:', error.message);
}

// Write multiline content with template literals
const script = `#!/bin/bash
echo "Starting application..."
npm install
npm start
`;
await sandbox.filesystem.writeFile('/app/start.sh', script);

// Write then read to verify
const newContent = 'Hello, World!';
await sandbox.filesystem.writeFile('/app/greeting.txt', newContent);
const readBack = await sandbox.filesystem.readFile('/app/greeting.txt');
console.log(readBack === newContent);  // true
```

**Notes:**
- Always writes UTF-8 encoded text
- Creates the file if it doesn't exist
- Overwrites existing files completely (previous content is lost)
- Requires absolute paths (paths should start with `/`)
- No encoding options available - always UTF-8

<br/>
<br/>

---

### `filesystem.mkdir(path)`

Create a directory in the sandbox filesystem, automatically creating parent directories as needed.

**Parameters:**

- `path` (string, required): Absolute path of the directory to create

**Returns:** `Promise<void>` - Resolves when the directory is successfully created

**Examples:**

```typescript
// Basic directory creation
await sandbox.filesystem.mkdir('/app/data');
console.log('Directory created');

// Multiple directories for project structure
await sandbox.filesystem.mkdir('/app/src');
await sandbox.filesystem.mkdir('/app/tests');
await sandbox.filesystem.mkdir('/app/dist');

// Directory already exists - succeeds silently
await sandbox.filesystem.mkdir('/app/data');
await sandbox.filesystem.mkdir('/app/data'); // No error thrown
console.log('Both calls succeeded');

// Error handling
try {
  await sandbox.filesystem.mkdir('/app/project/data');
  console.log('Directory created successfully');
} catch (error) {
  console.error('Failed to create directory:', error.message);
}
```

**Notes:**
- Automatically creates parent directories as needed
- Does not throw an error if the directory already exists
- Requires absolute paths (paths should start with `/`)
- Throws errors only on actual failures (permissions, invalid paths, disk space issues)

<br/>
<br/>

---

### `filesystem.readdir(path)`

List the contents of a directory in the sandbox filesystem.

**Parameters:**

- `path` (string, required): Absolute path to the directory to list

**Returns:** `Promise<FileEntry[]>` - Array of entries in the directory

**FileEntry interface:**
- `name` (string): Name of the file or directory
- `type` ('file' | 'directory'): Type of the entry
- `size` (number, optional): Size in bytes (for files)
- `modified` (Date, optional): Last modification timestamp

**Examples:**

```typescript
// Basic directory listing
const entries = await sandbox.filesystem.readdir('/app');
console.log(entries);
// [
//   { name: 'config.json', type: 'file', size: 245 },
//   { name: 'src', type: 'directory' },
//   { name: 'package.json', type: 'file', size: 512 }
// ]

// List and display all entries
const entries = await sandbox.filesystem.readdir('/app');
entries.forEach(entry => {
  console.log(`${entry.type === 'directory' ? '📁' : '📄'} ${entry.name}`);
});
// 📄 config.json
// 📁 src
// 📄 package.json


// Find specific files by extension
const entries = await sandbox.filesystem.readdir('/app/src');
const jsFiles = entries.filter(e => 
  e.type === 'file' && e.name.endsWith('.js')
);
console.log('JavaScript files:', jsFiles.map(f => f.name));

// Count files and directories
const entries = await sandbox.filesystem.readdir('/app');
const fileCount = entries.filter(e => e.type === 'file').length;
const dirCount = entries.filter(e => e.type === 'directory').length;
console.log(`Found ${fileCount} files and ${dirCount} directories`);

// Check if directory is empty
const entries = await sandbox.filesystem.readdir('/app/temp');
if (entries.length === 0) {
  console.log('Directory is empty');
} else {
  console.log(`Directory contains ${entries.length} items`);
}

// Error handling for non-existent directories
try {
  const entries = await sandbox.filesystem.readdir('/nonexistent');
  console.log(entries);
} catch (error) {
  console.error('Failed to read directory:', error.message);
  // "Failed to read directory: Directory not found: /nonexistent"
}

// Check existence before reading
const dirPath = '/app/optional-data';
if (await sandbox.filesystem.exists(dirPath)) {
  const entries = await sandbox.filesystem.readdir(dirPath);
  console.log(`Found ${entries.length} entries in ${dirPath}`);
} else {
  console.log('Directory does not exist');
}
```

**Notes:**
- Returns an array of FileEntry objects with file/directory metadata
- Requires absolute paths (paths should start with `/`)
- Only lists direct children - does not recursively list subdirectories
- Throws an error if the directory does not exist
- The `size` and `modified` fields may not be available on all providers
- Empty directories return an empty array (not an error)

<br/>
<br/>

---

### `filesystem.exists(path)`

Check if a file or directory exists at the specified path in the sandbox filesystem.

**Parameters:**

- `path` (string, required): Absolute path to the file or directory to check

**Returns:** `Promise<boolean>` - Returns `true` if the path exists (file or directory), `false` otherwise

**Examples:**

```typescript
// Basic file existence check
const exists = await sandbox.filesystem.exists('/app/config.json');
console.log(exists);  // true

// Basic directory existence check
const dirExists = await sandbox.filesystem.exists('/app/src');
console.log(dirExists);  // true

// Check for non-existent path (returns false, doesn't throw error)
const missing = await sandbox.filesystem.exists('/app/nonexistent.txt');
console.log(missing);  // false

// Check before reading to avoid errors
const configPath = '/app/config.json';
if (await sandbox.filesystem.exists(configPath)) {
  const content = await sandbox.filesystem.readFile(configPath);
  console.log('Config loaded:', content);
} else {
  console.log('Config file not found, using defaults');
}

// Check before writing to avoid overwriting
const outputPath = '/app/output.txt';
if (await sandbox.filesystem.exists(outputPath)) {
  console.log('File already exists, skipping write');
} else {
  await sandbox.filesystem.writeFile(outputPath, 'New content');
  console.log('File created');
}

// Verify file creation
await sandbox.filesystem.writeFile('/app/data.json', '{}');
const created = await sandbox.filesystem.exists('/app/data.json');
console.log('File created successfully:', created);  // true

// Verify file deletion
await sandbox.filesystem.writeFile('/app/temp.txt', 'temporary');
await sandbox.filesystem.remove('/app/temp.txt');
const stillExists = await sandbox.filesystem.exists('/app/temp.txt');
console.log('File still exists:', stillExists);  // false

// Verify directory creation
await sandbox.filesystem.mkdir('/app/logs');
const dirCreated = await sandbox.filesystem.exists('/app/logs');
console.log('Directory created:', dirCreated);  // true


// Check multiple files at once
const requiredFiles = ['/app/package.json', '/app/src/index.js', '/app/README.md'];
const checks = await Promise.all(
  requiredFiles.map(path => sandbox.filesystem.exists(path))
);
const allExist = checks.every(exists => exists);
console.log('All required files present:', allExist);
```

**Notes:**
- Returns a boolean value - never throws errors (unlike `readFile` or `readdir`)
- Works for both files and directories - no distinction in the return value
- Requires absolute paths (paths should start with `/`)
- Returns `false` for non-existent paths, not an error
- Cannot distinguish between a file and directory from the return value alone
- Useful for defensive programming to prevent errors before operations

<br/>
<br/>

---

### `filesystem.remove(path)`

Remove a file or directory from the sandbox filesystem. For directories, this recursively removes all contents.

**Parameters:**

- `path` (string, required): Absolute path to the file or directory to remove

**Returns:** `Promise<void>` - Resolves when the file or directory is successfully removed

**Examples:**

```typescript
// Basic file removal
await sandbox.filesystem.writeFile('/app/temp.txt', 'temporary data');
await sandbox.filesystem.remove('/app/temp.txt');
console.log('File removed');

// Basic directory removal (recursive)
await sandbox.filesystem.mkdir('/app/old-data');
await sandbox.filesystem.writeFile('/app/old-data/file1.txt', 'data');
await sandbox.filesystem.writeFile('/app/old-data/file2.txt', 'data');
await sandbox.filesystem.remove('/app/old-data');
console.log('Directory and all contents removed');

// Remove file and verify deletion
await sandbox.filesystem.writeFile('/app/output.txt', 'content');
await sandbox.filesystem.remove('/app/output.txt');
const exists = await sandbox.filesystem.exists('/app/output.txt');
console.log('File still exists:', exists);  // false

// Remove directory with nested contents
await sandbox.filesystem.mkdir('/app/cache/images/thumbnails');
await sandbox.filesystem.writeFile('/app/cache/data.json', '{}');
await sandbox.filesystem.writeFile('/app/cache/images/photo.jpg', 'image data');
await sandbox.filesystem.remove('/app/cache');
console.log('Entire cache directory tree removed');

// Error handling for non-existent paths
try {
  await sandbox.filesystem.remove('/app/nonexistent.txt');
} catch (error) {
  console.error('Failed to remove:', error.message);
  // "Failed to remove: File not found: /app/nonexistent.txt"
}

// Safe removal with existence check
const filePath = '/app/optional-cache.json';
if (await sandbox.filesystem.exists(filePath)) {
  await sandbox.filesystem.remove(filePath);
  console.log('Cache file removed');
} else {
  console.log('No cache file to remove');
}
```

**Notes:**
- Works for both files and directories - no distinction needed
- **Recursive deletion for directories** - removes all contents and subdirectories (like `rm -rf`)
- Requires absolute paths (paths should start with `/`)
- Throws an error if the path does not exist
- **Deletion is permanent** - no recycle bin, trash, or undo capability
- **Use with caution** - destructive operation that cannot be reversed
- For directories, all nested files and subdirectories are removed automatically
- No confirmation prompt - removal happens immediately

---

### `filesystem.writeFileMany(files)`

Write several files in one call. Each entry is `{ path, content }`; the writes run concurrently.

**Parameters:**

- `files` (`Array<{ path: string; content: string }>`, required): The files to write

**Returns:** `Promise<void>` - Resolves when every file is written

```typescript
await sandbox.filesystem.writeFileMany([
  { path: '/app/config.json', content: JSON.stringify({ debug: false }) },
  { path: '/app/src/index.js', content: 'console.log("hello");' },
]);
```

### `filesystem.readFileMany(paths)`

Read several files in one call. Results keep the order of `paths` even when the reads finish out of order.

**Parameters:**

- `paths` (string[], required): Absolute paths to read

**Returns:** `Promise<string[]>` - File contents, one per path, in the same order

```typescript
const [config, entry] = await sandbox.filesystem.readFileMany([
  '/app/config.json',
  '/app/src/index.js',
]);
```

### `filesystem.deleteFileMany(paths)`

Remove several files or directories in one call. Each path is removed recursively, like `remove`.

**Parameters:**

- `paths` (string[], required): Absolute paths to remove

**Returns:** `Promise<void>` - Resolves when every path is removed

```typescript
await sandbox.filesystem.deleteFileMany(['/app/dist', '/app/tmp/build.log']);
```

**Notes for the batch methods:**
- Operations run concurrently; a batch is not atomic. The promise rejects with the first failure, so treat files whose operation already finished as done and re-check before retrying.
- An empty array resolves immediately without calling the provider.
- Per-file size limits still apply; split large uploads or use CLI transfers.
