---
"computesdk": minor
"@computesdk/provider": minor
"@computesdk/aws": minor
"@computesdk/namespace": minor
"@computesdk/cli": minor
---

Windows sandboxes: `os: 'windows'` is a standard OS. AWS EC2 boots it from a Windows Server AMI and runs commands through SSM `AWS-RunPowerShellScript`; Namespace boots bare Windows Server machines on amd64 (`shape.os: "windows"`). Windows instances run PowerShell, with a PowerShell filesystem fallback (`PowerShellFileSystem`) and the new `InstanceMethods.shell` hook. The CLI takes `--os windows`.
