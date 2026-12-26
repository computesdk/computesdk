---
"@computesdk/kedge": minor
---

Commands, file transfers and other sandbox operations now go straight to the machine running the sandbox when possible, and through the API otherwise. Over HTTP/2, a command whose connection stops responding now usually fails after about 30 seconds, instead of hanging.
