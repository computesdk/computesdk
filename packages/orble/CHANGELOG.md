# @computesdk/orble

## 1.0.15

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.14

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.13

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.12

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.11

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.10

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.9

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.8

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.7

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.0.6

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.5

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.4

### Patch Changes

- bdbea1c: `getUrl({ port, newToken: true })` replaces a token port's token and returns the new URL, so URLs handed out before stop working. Orble supports it and throws for a port that isn't shared by token; other providers and the gateway throw instead of returning the old URL. Providers opt in with `replacesUrlTokens: true`.
- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.3

### Patch Changes

- 261c2a6: Add a `keepAwake` create option that turns off Orble's idle suspension for the new box.
- aceec5e: `getUrl` without `public: true` now shares the port as an Orble token port and returns a URL carrying its token, so it opens in a browser without an Orble sign-in. A `ws`/`wss` URL for a token port throws, since Orble redeems the token with a redirect a WebSocket handshake can't follow.

## 1.0.2

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.0.1

### Patch Changes

- e797b4e: Add Orble provider
- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30
