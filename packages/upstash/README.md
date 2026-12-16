# @computesdk/upstash

Upstash Box provider for ComputeSDK - Execute code in cloud sandboxes with full filesystem access, shell commands, snapshots, and preview URLs.

## Installation

```bash
npm install @computesdk/upstash
```

## Setup

1. Get your Upstash Box API key from [console.upstash.com](https://console.upstash.com/)
2. Set the environment variable:

```bash
export UPSTASH_BOX_API_KEY=your_api_key_here
```

## Quick Start

```typescript
import { upstash } from '@computesdk/upstash';

const compute = upstash({ apiKey: process.env.UPSTASH_BOX_API_KEY });

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand(`python - <<'PY'
import pandas as pd
print(pd.__version__)
PY`);

console.log(result.stdout);
await sandbox.destroy();
```

## Configuration

### Environment Variables

```bash
export UPSTASH_BOX_API_KEY=your_api_key_here
```

### Configuration Options

```typescript
interface UpstashConfig {
  /** Upstash Box API key - if not provided, will use UPSTASH_BOX_API_KEY env var */
  apiKey?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Upstash SDK request timeout in milliseconds (the SDK's default: 600000) */
  timeout?: number;
}
```

## Features

Pass Upstash's native `size` option when creating a box or restoring a snapshot:

```typescript
const sandbox = await compute.instances.create({ size: 'medium' });
const restored = await compute.instances.create({ snapshotId: 'snap_...', size: 'medium' });
```

The [official Box sizes](https://upstash.com/docs/box/overall/how-it-works#box-size)
are `small` (2 cores / 4 GB), `medium` (4 / 8 GB), and `large` (8 / 16 GB).
These native names differ from ComputeSDK standard size classes. Omitting
`size` leaves the choice to Upstash. The option also applies to ephemeral boxes.

- **Command Execution** - Run shell commands in sandbox (Python/Node.js available)
- **Filesystem Operations** - Full file system access
- **Preview URLs** - Get publicly accessible URLs for running services
- **Snapshots** - Save and restore sandbox state

## API Reference

### Command Execution

```typescript
// Run Python code via heredoc
const result = await sandbox.runCommand(`python - <<'PY'
import json
data = {"message": "Hello from Python"}
print(json.dumps(data))
PY`);

// Run Node.js code via heredoc
const result = await sandbox.runCommand(`node - <<'JS'
const data = { message: "Hello from Node.js" };
console.log(JSON.stringify(data));
JS`);

```typescript
// List files
const result = await sandbox.runCommand('ls -la');

// Install packages
const result = await sandbox.runCommand('pip install requests');

// Run with environment variables
const result = await sandbox.runCommand('echo $MY_VAR', {
  env: { MY_VAR: 'hello' },
});

// Run with working directory
const result = await sandbox.runCommand('ls', { cwd: '/workspace/home/myproject' });

// Run in background
const result = await sandbox.runCommand('node server.js', { background: true });
```

Foreground commands run as a background shell job in the box, read in short
requests, so a long command is not cut off by a request timeout. A command
with `timeout` is killed at it and returns exit code 124; without one it runs
until it finishes.

### Filesystem Operations

```typescript
// Write file
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');

// Read file
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// Create directory
await sandbox.filesystem.mkdir('/tmp/data');

// List directory contents
const files = await sandbox.filesystem.readdir('/tmp');

// Check if file exists
const exists = await sandbox.filesystem.exists('/tmp/hello.py');

// Remove file or directory
await sandbox.filesystem.remove('/tmp/hello.py');
```

### Preview URLs

```typescript
// Get a publicly accessible URL for a running service
const url = await sandbox.getUrl({ port: 3000 });
console.log(url); // https://<box-id>-3000.box.upstash.io
```

### Snapshots

```typescript
import { upstash } from '@computesdk/upstash';

const compute = upstash({ apiKey: process.env.UPSTASH_BOX_API_KEY });

// Create a snapshot of a running sandbox
const snapshot = await compute.snapshot.create(sandbox.id, {
  name: 'my-checkpoint',
});

console.log(snapshot.id, snapshot.metadata);

// Restore from a snapshot
const restored = await compute.instances.create({
  snapshotId: snapshot.id,
});
```

### Sandbox Management

```typescript
// Get sandbox info
const info = await sandbox.getInfo();
console.log(info.id, info.status, info.createdAt);

// Reconnect to existing sandbox
const existing = await compute.instances.getById('box-id');

// List all sandboxes
const sandboxes = await compute.instances.list();

// Destroy sandbox
await sandbox.destroy();
```

## Error Handling

```typescript
import { upstash } from '@computesdk/upstash';

try {
  const compute = upstash({ apiKey: process.env.UPSTASH_BOX_API_KEY });
  const sandbox = await compute.instances.create();

  const result = await sandbox.runCommand('invalid code');
} catch (error) {
  if (error.message.includes('Missing Upstash Box API key')) {
    console.error('Set UPSTASH_BOX_API_KEY environment variable');
  } else if (error.message.includes('authentication failed')) {
    console.error('Check your Upstash Box API key');
  } else if (error.message.includes('quota exceeded')) {
    console.error('Upstash usage limits reached');
  }
}
```

## Examples

### Data Science Workflow

```typescript
import { upstash } from '@computesdk/upstash';

const compute = upstash({ apiKey: process.env.UPSTASH_BOX_API_KEY });
const sandbox = await compute.instances.create();

// Create project structure
await sandbox.filesystem.mkdir('/analysis/data');
await sandbox.filesystem.mkdir('/analysis/output');

// Write input data
const csvData = `name,age,city
Alice,25,New York
Bob,30,San Francisco
Charlie,35,Chicago`;

await sandbox.filesystem.writeFile('/analysis/data/people.csv', csvData);

// Process data with Python
const result = await sandbox.runCommand(`python - <<'PY'
import pandas as pd
import matplotlib.pyplot as plt

# Read data
df = pd.read_csv('/analysis/data/people.csv')
print("Data loaded:")
print(df)

# Calculate statistics
avg_age = df['age'].mean()
print(f"\\nAverage age: {avg_age}")

# Create visualization
plt.figure(figsize=(8, 6))
plt.bar(df['name'], df['age'])
plt.title('Age by Person')
plt.savefig('/analysis/output/age_chart.png')
print("\\nChart saved!")
PY`);

console.log(result.stdout);

await sandbox.destroy();
```

### Web Server with Preview URL

```typescript
import { upstash } from '@computesdk/upstash';

const compute = upstash({ apiKey: process.env.UPSTASH_BOX_API_KEY });
const sandbox = await compute.instances.create();

// Write a simple server
await sandbox.filesystem.writeFile('/server.js', `
const http = require('http');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok' }));
});
server.listen(3000, () => console.log('Server running on port 3000'));
`);

// Start server in background
await sandbox.runCommand('node /server.js', { background: true });

// Get the public URL
const url = await sandbox.getUrl({ port: 3000 });
console.log('Server available at:', url);

await sandbox.destroy();
```

## Best Practices

1. **Resource Management**: Always destroy sandboxes when done to free resources
2. **Error Handling**: Use try-catch blocks for robust error handling
3. **Timeouts**: Pass `timeout` to `runCommand` for long-running tasks. A create `timeout` on an ephemeral box (`ephemeral: true`) becomes its `ttl`: rounded up to whole seconds, at most 3 days (longer is refused). On a full box, a `timeout` over 6 hours turns on `keepAlive` (paid plans) so the box does not auto-pause when idle
4. **File Paths**: All paths are resolved relative to `/workspace/home`
5. **Snapshots**: Use snapshots to save and restore sandbox state for reproducible environments
6. **API Key Security**: Never commit API keys to version control

## Limitations

- **File Paths**: All filesystem operations are scoped under `/workspace/home`
- **Memory Limits**: Subject to Upstash Box resource constraints
- **Snapshot Deletion**: Snapshot deletion requires a box context
- **Template Support**: Use snapshots instead of templates for saving box state

## Support

- [Upstash Documentation](https://upstash.com/docs)
- [ComputeSDK Issues](https://github.com/computesdk/computesdk/issues)
- [Upstash Console](https://console.upstash.com/)

## License

MIT

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
