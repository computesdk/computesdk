---
name: get-started
description: First run of ComputeSDK — start a small cloud sandbox, serve a hello-world web page from it, and hand the user a live preview URL in a couple of minutes. Use right after the plugin is installed or connected, or when the user asks to get started, try ComputeSDK, see a demo, or check that the connection works.
---

# Get started with ComputeSDK

Goal: one working result the user can open in a browser. Start a small Linux
sandbox, serve a one-page site from it, and return its live preview URL. Keep
it short. Don't survey every feature first.

Explicit user instructions win over this skill. If the user asks for something
else (another language, a bigger size, no sandbox at all), do that instead.

## Steps

1. **Say what will happen, in one line.** For example: "I'll start a small
   cloud sandbox, serve a hello-world page from it and give you its preview
   URL. It bills per hour from your organization's ComputeSDK credit and stops
   by itself after 30 minutes." Running setup, or asking to try it, is the
   go-ahead. Don't ask again.
2. **Create the sandbox** with `create_sandbox`: `size: "small"`,
   `timeoutMs: 1800000` (30 minutes), `ports: [8000]` (some providers only
   open ports at create), `label: "computesdk-get-started"`, and a new
   `idempotencyKey`. Don't pin a provider; the router picks one. From the
   result, note where it landed (`placement`) and its hourly rate
   (`rateUsd.perHour`; `get_sandbox` shows it too). If `setupStatus` is
   `"bootstrapping"`, poll `get_sandbox` until it is `"ready"`.
3. **Write the page.** `write_file` at `/tmp/hello/index.html`: a minimal HTML
   page that says "Hello from ComputeSDK" and names the provider it runs on.
4. **Start the server** with `start_process`, listening on `0.0.0.0:8000`
   (not `localhost`, or the preview returns 502):
   - `python3 -m http.server 8000 --bind 0.0.0.0 --directory /tmp/hello`
   - If `python3` isn't there, use Node:
     `node -e "require('http').createServer((q,s)=>s.end(require('fs').readFileSync('/tmp/hello/index.html'))).listen(8000,'0.0.0.0')"`
   Check it with `process_status`. If the process exited, read its output,
   fix it, and try once more.
5. **Get the URL.** Call `sandbox_url` with the sandbox `id` and `port: 8000`.
   Confirm the page loads with `run_command`, for example
   `python3 -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8000').read()[:200])"`.
6. **Report:** the preview URL (as a link), the provider it runs on, the
   hourly price, and that it stops by itself after 30 minutes. Offer to delete
   it now with `destroy_sandbox`, or to keep building on it.
7. **Suggest a next step**, in one sentence. For example: build a real app in
   the same sandbox, clone a public repo and run its tests, or start a coding
   agent on a longer task.

## If something goes wrong

- `insufficient_credits`: the organization is out of prepaid credit. Tell the
  user an org owner or admin can add credit in the ComputeSDK dashboard, and
  that https://www.computesdk.com/pricing explains how credit works. Never
  share a checkout, top-up or billing link. Stop there.
- `no_provider_fits`: nothing can place a small sandbox right now. Show the
  reasons in the error, then tell the user and offer to try once more without
  `size` (the default, `medium`, at its hourly rate) with a new
  `idempotencyKey`. If that fails too, report the reasons and stop.
- `sandbox_url` fails because the provider has no public ingress: say so,
  destroy the sandbox, and offer to retry with that provider in `ignore`
  (a new `idempotencyKey`, since the arguments changed).
- A create that errors or times out: retry with the same `idempotencyKey`, so
  you never start a second, duplicate sandbox.
- A 401 or 403 on the first call: the connection isn't signed in or lacks
  permission. Ask the user to reconnect ComputeSDK and approve the requested
  permissions.

## Rules

- Create exactly one sandbox for this walkthrough.
- Never print, echo, or write secrets.
- Quote prices per hour, from the tool output only.
