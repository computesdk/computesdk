---
"@computesdk/boat": minor
---

Boat instances support `pause()` and `resume()`: a stop that saves the disk, then a resume of the same sandbox id. Processes and memory are not preserved (`pauseCapabilities: { memory: false }`).
