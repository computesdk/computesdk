# @computesdk/codewire

Codewire provider adapter for ComputeSDK — isolated Cloud Hypervisor VM (`standard`) and `gvisor` sandboxes.

## Installation

```bash
npm install @computesdk/codewire
```

## Configuration

Set `CODEWIRE_API_KEY` (and optionally `CODEWIRE_ORGANIZATION_ID` and `CODEWIRE_API_URL`):

```bash
CODEWIRE_API_KEY=cw_...
```

## Usage

```typescript
import { codewire } from '@computesdk/codewire';

const compute = codewire({
  apiKey: process.env.CODEWIRE_API_KEY,
});

const sandbox = await compute.instances.create();
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);
await sandbox.destroy();
```
