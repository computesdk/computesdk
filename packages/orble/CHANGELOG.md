# @computesdk/orble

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
