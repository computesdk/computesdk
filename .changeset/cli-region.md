---
"@computesdk/cli": patch
---

`--region` on sandbox create, run, new and route takes standard areas (`us-west,us-east`, any case) or, with one `--provider`, that provider's own region id (`--provider vercel --region sfo1`). `--region-class` stays as a hidden alias. Areas are strict unless you add `--region-prefer`, which falls back to any region; `--region-only` is now hidden, since strict is the default.
