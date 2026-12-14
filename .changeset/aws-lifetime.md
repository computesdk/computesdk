---
"@computesdk/aws": patch
---

Declare instance lifetimes: an AgentCore session lasts 15 minutes by default and 8 hours at most; an EC2 instance has no lifetime limit. Neither can be extended.
