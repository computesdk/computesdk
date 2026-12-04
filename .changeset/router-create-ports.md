---
'computesdk': patch
---

`compute.instances.create({ ports: [3000] })` through the ComputeSDK platform now exposes those ports at create. Modal, Vercel and Buddy only open ports when a sandbox is created, so `getUrl({ port })` for an undeclared port fails there; other providers ignore the option.
