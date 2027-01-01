# @computesdk/notte

## 0.3.46

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.3.45

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.3.44

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.3.43

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.3.42

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.3.41

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.3.40

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.3.39

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.3.38

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.3.37

### Patch Changes

- 48c3326: Add a `region` option to `notte()` that sends every API call to Notte's regional host, e.g. `region: 'us-east'` → `https://us-east.notte.cc`.

## 0.3.36

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.3.35

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.3.34

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.3.33

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.3.32

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.3.31

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.3.30

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.3.29

### Patch Changes

- 3a632b9: Map `keepAlive: true` to Notte's idle timeout. Notte has no keep-alive flag; a disconnected session stays open until `idle_timeout_minutes` elapses, and the API default is 3 minutes, so `keepAlive` was silently dropped and keep-alive sessions closed 3 minutes after the client went idle. `keepAlive: true` now sets `idle_timeout_minutes` to the session's max duration (15 minutes by default, or the explicit `timeout`), capped at Notte's 30-minute limit.
- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.3.28

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.3.27

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.3.26

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.3.25

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.3.24

### Patch Changes

- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.3.23

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.3.22

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.3.21

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.3.20

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.3.19

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.3.18

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.3.17

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.3.16

### Patch Changes

- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.3.15

### Patch Changes

- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.3.14

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.3.13

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.3.12

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.3.11

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.3.10

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.3.9

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.3.8

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.3.7

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.3.6

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.3.5

### Patch Changes

- 328da85: Preserve explicit `stealth: false` and `proxies: false` browser session options where provider APIs support them, and warn once when a provider cannot honor the option.

## 0.3.4

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 0.3.3

### Patch Changes

- computesdk@4.1.2
- @computesdk/provider@2.1.2

## 0.3.2

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 0.3.1

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 0.3.0

### Minor Changes

- baf1ac3: Add `@computesdk/notte` browser provider for cloud browser sessions powered by Notte (https://notte.cc). Wraps `notte-sdk` via the `defineBrowserProvider` factory, parallel to `@computesdk/kernel` and `@computesdk/browserbase`.

  - Session lifecycle: `create / getById / list / destroy / getConnectUrl` via `notte-sdk`'s `sessionStart / sessionStatus / listSessions / sessionStop` helpers. `connectUrl` returns Notte's CDP WebSocket endpoint with a short-lived JWT (not the API key) — does not require the same "treat as secret" handling as anchorbrowser/steel.
  - Profiles: `create / get / list / delete` via `profileCreate / profileGet / profileList / profileDelete`.
  - Maps session options: `viewport → viewport_width/viewport_height`, `timeout (sec) → max_duration_minutes`, `profileId → profile.{id, persist:true}`. Proxies are mapped two ways: `boolean` toggles Notte's default proxy pool; `ProxyConfig[]` is mapped via the first element only (Notte's runtime accepts a single proxy per session — multi-element arrays return HTTP 500; matches `@computesdk/hyperbrowser`'s "first ProxyConfig wins" convention). Per-element mapping: entries with a `server` URL become Notte `ExternalProxy` (server/username/password forwarded); entries without a `server` use Notte's managed pool with `geolocation.country` (lossy: ComputeSDK `type` discriminator, sub-country geolocation, and `domainPattern` are dropped because Notte doesn't model them). `type: 'custom'` without a `server` throws. `stealth`, `keepAlive`, `recording`, `logging`, `userMetadata`, `extensionIds` have no direct Notte equivalent yet.
  - Auth via `NOTTE_API_KEY` env var or explicit `apiKey` config; base URL configurable via `NOTTE_API_URL` or `baseUrl`.
