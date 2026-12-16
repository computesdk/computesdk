---
"@computesdk/buildpulse": patch
"@computesdk/cloudflare": patch
"@computesdk/cocoonstack": patch
"@computesdk/codesandbox": patch
"@computesdk/codewire": patch
"@computesdk/collimate": patch
"@computesdk/createos-sandbox": patch
"@computesdk/daytona": patch
"@computesdk/digitalocean": patch
"@computesdk/docker": patch
"@computesdk/ec2-firecrab": patch
"@computesdk/freestyle": patch
"@computesdk/gcp": patch
---

runCommand timeouts follow the contract: with no `timeout` nothing kills the command (no adapter constant, SDK default or HTTP timeout), and with a `timeout` the command is killed in the sandbox and returns exit code 124 instead of throwing. Commands that can outlast one vendor exec (BuildPulse 600 s, Cloudflare 15 min, Codewire 60 s unary, Collimate over 240 s or untimed, CreateOS and Docker with a timeout, Cloud Run stateful over 240 s or untimed, Freestyle over 24 h) run as shell jobs.
