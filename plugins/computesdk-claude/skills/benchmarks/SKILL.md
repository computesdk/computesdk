---
name: benchmarks
description: Read ComputeSDK benchmark results — list benchmarks, runs and per-provider results, reliability and uptime, per-iteration latencies, run timelines, failed tasks, workers and their logs. Use when the user asks how sandbox providers compare, how a benchmark run went, or for a provider's reliability.
---

# ComputeSDK benchmarks

Benchmarks measure sandbox providers on speed and reliability. This skill
reads their results. Creating, archiving, pausing, excluding and re-running benchmarks
need an org API key, so they are done in the ComputeSDK dashboard or with the
`compute bench` CLI, not from an assistant connection.

## Workflow

1. `benchmarks_list` — benchmarks the org can read, with run counts. Entries
   marked `locked: true` are catalog benchmarks the org isn't entitled to yet.
   `benchmarks_list_org_runs` is the org's latest runs across all of them.
2. `benchmarks_list_runs` — runs of one benchmark, newest first. Narrow with
   `participants`, `since`/`until` (with `timeZone` for date-only bounds).
3. `benchmarks_get_run_overview` — one run as the dashboard shows it, with
   participants ranked best first. `benchmarks_get_results` (several runs) and
   `benchmarks_get_run_results` (one run) give success rates and latency
   p50/p95/p99 per participant. Latency covers successful tasks only: report
   the success rate beside it.
4. Drill in: `benchmarks_get_run_iterations` (per-iteration rows, where
   outliers show), `benchmarks_get_run_timeline` (progress over time),
   `benchmarks_get_run_task_results` (failed tasks with error codes),
   `benchmarks_list_run_workers`.
5. Reliability: `benchmarks_get_reliability` (uptime and missed slots) and
   `benchmarks_get_reliability_cards` (trailing-24-hour status per
   participant).
6. Logs: `benchmarks_get_participant_logs` — one participant's worker logs
   for a run. Lines are capped to protect context: raise `maxLines` or narrow
   with `workerId`. `benchmarks_read_artifact` reads a worker artifact.
7. `benchmarks_list_exclusions` — windows where a participant's results don't
   count (such as a provider incident). Mention them when they overlap the
   dates you compare.

## Rules

- Compare providers on the same benchmark and the same date range only.
- Quote numbers from the tool output, with their units (ms, percent).
- Never print, echo, or write secrets, including any that appear in logs.
