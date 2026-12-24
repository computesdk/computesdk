# @computesdk/tenki (deprecated)

> **Deprecated:** Tenki is now Luxor, and this package has moved to [`@computesdk/luxor`](../luxor):
>
> ```bash
> npm install @computesdk/luxor
> ```
>
> ```typescript
> import { luxor } from '@computesdk/luxor'
> ```

`@computesdk/tenki` now re-exports `@computesdk/luxor`, so existing imports keep working:

```typescript
import { tenki } from '@computesdk/tenki' // still works, but deprecated
```

The provider id is still `tenki` in this package. In `@computesdk/luxor` it is `luxor`. See [Migrating from `@computesdk/tenki`](../luxor/README.md#migrating-from-computesdktenki).

---

[ComputeSDK Sandbox Router](https://www.computesdk.com/sandbox-router)
