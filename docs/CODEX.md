# Codex Guide

Career-ops supports Codex through the same shared router used by the other CLI integrations.

## How Codex maps to career-ops

- `AGENTS.md` is the shared instruction source.
- Root `CODEX.md` is the thin Codex wrapper that imports `AGENTS.md`.
- This file is the human-facing guide for running career-ops workflows from Codex.

## Interactive Codex

Start Codex in the repository root:

```bash
cd career-ops
codex
```

Codex may not expose a native `/career-ops` slash command. When it does not, ask for the same workflow in plain language:

```text
Evaluate this JD with career-ops auto-pipeline: https://company.com/jobs/123
Run the career-ops scan mode and summarize new matches.
Run the career-ops pipeline mode for data/pipeline.md.
Run the career-ops pdf mode for the latest evaluated role.
Run the career-ops email mode for the latest evaluated role. Draft only; never sends, submits, or clicks.
Run the career-ops tracker mode and summarize the current statuses.
```

## One-shot workers

For single commands or batch workers, use `codex exec`:

```bash
codex exec "Evaluate this JD with career-ops auto-pipeline: https://company.com/jobs/123"
codex exec "Run career-ops scan mode in this repo and summarize new matches."
codex exec "Run career-ops pipeline mode for data/pipeline.md."
codex exec "Run career-ops pdf mode for the latest evaluated role."
codex exec "Run career-ops email mode for the latest evaluated role. Draft only; do not send, submit, or click anything."
codex exec "Run career-ops tracker mode and summarize the current statuses."
```

## Notes

- If your Codex environment exposes slash commands, the shared `/career-ops` router semantics still apply.
- If it does not, use the same mode names through prompts or `codex exec`.
- Browser-heavy flows such as `scan`, `pipeline`, and `apply` still depend on Playwright browser tools being available in the active agent setup.

## Live Drive data

Use a local Git checkout on each computer and an explicit, private Drive data folder. Install Node and Playwright in each checkout. Open the checkout as the primary Codex Local project and attach the available-offline data folder as a secondary folder. Put the actual absolute path in that checkout's `.career-ops-data` file. Test from each OS using disposable data before granting that computer write access.

Keep `.env`, `.mcp.json`, raw scan audits, browser profiles, backup snapshots, `.git` and SQLite outside Drive. `CAREER_OPS_SCAN_AUDIT_DIR` can point the manual scanner's audit output to a local directory. Use `--chrome-path="<absolute executable path>"` only when a custom browser is needed. When using the tracker SQLite index with a live data root, keep any `CAREER_OPS_TRACKER_DB` override outside it.

Initialize only on the designated writer after its disposable-data pilot passes. After the peer passes its pilot, configure its local checkout and enroll it on that machine. Enrollment keeps it read-only until the first verified handoff.

```sh
node live-data-handoff.mjs init --host windows --peer mac
node live-data-handoff.mjs enroll --host mac
```

Run `node live-data-handoff.mjs status` to inspect the current state. Save its workspace ID in `.career-ops-workspace` in the local checkout. `.career-ops-data` then tells that checkout where to look, and the ID tells it which workspace to accept. `CAREER_OPS_LIVE_WORKSPACE` can supply the expected ID explicitly for a controlled launcher. The shared root should contain the canonical `data/applications.md`. `node live-data-handoff.mjs check` must pass before any direct writes from a Codex session. Use an isolated code checkout with a disposable data root when testing different configurations.

When switching computers, stop local writers and finish or reconcile any interrupted operation. Save your narrative handoff using relative data paths. Run `node live-data-handoff.mjs finish --to mac` on Windows, or `finish --to windows` on the Mac. Wait for Drive to finish syncing on both computers, then run `node live-data-handoff.mjs resume --id <exact-id>` on the named recipient, using the ID from the outgoing command. The receiver verifies that the file set and SHA-256 hashes match before enabling guarded writes.

Continue using one writer at a time, including direct edits and other apps. `finish` refuses while an integrated writer holds a local job lease. Let those jobs exit and retry the handoff. Stop manual edits before transferring as well. Keep optional dashboard and batch writes out of the live workspace until exercised separately. If doctor reports `autoRepairBlocked` on standby, wait for sync and let the current writer check missing files. If the host is offline or a transfer fails, retain the last verified copy and keep the standby read-only while you reconcile the source. Keep an independent, periodic data backup.

Enroll one installation per host name. Keep each installation's grant on that machine, outside Google Drive and cross-device backups. When replacing a device, retire its write access before enrolling a replacement. If a job failed after making changes, reconcile the tracker, status ledger, follow-ups, and affected artifact indexes before handing off. A matching snapshot verifies the transferred files and their contents.
