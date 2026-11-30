---
"@computesdk/cli": patch
---

`--region` on sandbox create, run, new and route takes standard areas (`us-west,us-east`) or, with one `--provider`, that provider's own region id (`--provider vercel --region sfo1`). `--region-class` stays as a hidden alias.
