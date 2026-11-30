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

Set the checkout-local `.career-ops-workspace` file to the workspace ID reported by `node live-data-handoff.mjs status`. For a controlled launcher, `CAREER_OPS_LIVE_WORKSPACE` can supply the same ID. Keep `data/applications.md` in the data root as the canonical tracker. Before direct edits, run `node live-data-handoff.mjs check` from the checkout. Add `--target <absolute-path>` for each direct destination. Worker prompts should pass both roots and require the same check before direct edits.

### Direct writes

A version 2 workspace reports `admission: "direct"` in `status`. Either pinned checkout can use the guarded career-ops commands after Drive finishes syncing. When moving between computers, finish the current writes and let Drive sync before starting a write from the other machine. This applies to scheduled jobs, background workers and direct edits. Local operation locks protect same-machine writes. Google Drive can produce conflicts if two computers edit the same file before syncing. Resolve any conflict copies before continuing, particularly the tracker, status ledger and pipeline. Save an optional narrative session note in `data/handoffs/`.

Use the canonical CLI for changes to the tracker and pipeline. The web status, tracker-delete and pipeline-add endpoints call guarded core code. The Go dashboard calls `set-status.mjs` for live tracker status updates and needs Node available from its local checkout. Web edits that write configuration, follow-up files, memory, ingestion output or launch writing workers are limited to standalone workspaces. Use the corresponding career-ops mode from the local checkout. Run the shell batch runner, legacy model evaluation and tailoring runners, and standalone bulk scanners against a standalone workspace. For live work use the guarded scanners, evaluation mode and canonical tracker merge. Keep browser logs and derived web caches local.

### Pilot and one-time activation

Use a disposable shared Drive folder and a separate local checkout on each operating system. Use synthetic tracker rows and separate local state directories. Keep the production Drive folder and its pin out of the pilot. From the Windows pilot checkout, place a valid synthetic tracker at `data/applications.md` in the disposable data root, configure its path, then run:

```sh
node live-data-handoff.mjs init --host windows --peer mac
node live-data-handoff.mjs status
```

Save the reported workspace ID in both pilot checkout pins. Before activation, the un-enrolled Mac should report read-only and `check` should fail there. Close all writers and let Drive sync before running this command from the current writer:

```sh
node live-data-handoff.mjs activate-direct --workspace <exact-workspace-id> --confirm
node live-data-handoff.mjs check
```

After Drive syncs on both computers, check for `admission: "direct"` and `mode: "write"` on the Mac. Confirm the Mac write check fails for a wrong pin, an override pointing to a different tracker, and a `--target` outside the workspace. Restore the clean pilot environment between negative checks. Run `node set-status.mjs --row 1 Interview --json` on Windows and let Drive finish syncing. Verify the tracker row and `data/status-log.tsv` on the Mac. Then run `node set-status.mjs --row 1 Offer --json` from the Mac and verify the resulting tracker and ledger on Windows. Run `node tracker.mjs sync` on each host and confirm the SQLite database lives outside Drive. Exercise normal web or Go dashboard launchers in this same pilot if you use them.

After both native pilots pass and production activation is authorized, take a verified backup, let Drive finish syncing on both computers, and stop existing writers and older clients. Install the new code and verify the production pin on each computer. The **current version 1 writer** runs `activate-direct` with the exact production workspace ID. Wait for the version 2 marker to land on both computers before either starts production writes. Older guarded JS clients reject version 2 once the marker reaches them. Older direct writers or offline copies may still write, so keep them closed. The command changes only the workspace marker and preserves the UUID and prior receipt. Code updates alone leave a version 1 workspace in version 1. Update the private `modes/_custom.md` after cutover to retire its legacy write-transfer prompts.

### Legacy version 1

Version 1 remains in force until explicit activation. During its setup the first writer uses `init --host windows --peer mac`, and the peer uses `enroll --host mac`. The peer stays read-only until a verified transfer. Use the following commands only with version 1.

#### Handoff in a Codex chat

The shared `modes/_custom.md` holds your conversation rules. For a definite switch, say “Switch to Windows now” or “Switch to Mac now” on the sender. Codex checks write access, asks once for confirmation, then drains local writers and publishes the transfer. After Drive syncs on both computers, say “Resume the career-ops handoff” on the receiver.

If your plans are uncertain, “Hand off to Windows” or “Hand off to Mac” asks whether to prepare a reclaimable transfer. Preparation pauses writes on the sender and saves the handoff ID on that computer. “Finish the session” by itself gives you a progress summary and leaves the current grant or preparation in place.

On the sender, say “Reclaim write access” to cancel the prepared handoff and restore local writes. The receiving computer can stay off. If you are ready to switch, say “Finalize the handoff” on the sender. After your confirmation, Codex releases write access and publishes the receipt to Drive.

After Drive syncs on both computers, say “Resume the career-ops handoff” on the receiver. Codex reads the ID from the shared `.career-ops-live-handoff.json` receipt and verifies the data before enabling writes. Once finalization starts, the receiver must complete the transfer and hand it back to return write access to the sender. Drive sync can lag, so the sender cannot establish from its local view whether the receiver has already accepted a published handoff.

#### Handoff commands

When switching computers, stop local writers and finish or reconcile any interrupted operation. Save your narrative handoff using relative data paths before pausing writes. Update the checkout on each computer that will prepare or reclaim handoffs. For a Mac-to-Windows handoff, run `node live-data-handoff.mjs prepare --to windows` on the Mac. Copy the ID from the output or look it up under `prepared.id` with `status`. Run `node live-data-handoff.mjs reclaim --id <prepared-id>` to restore Mac writes, or `node live-data-handoff.mjs finish --to windows --id <prepared-id>` to publish that handoff. Use `--to mac` when sending from Windows.

An immediate release uses `node live-data-handoff.mjs finish --to <peer>` and goes straight to publication. If publication is interrupted, retry the same `finish` operation on the sender. Wait for Drive to finish syncing on both computers, then run `node live-data-handoff.mjs resume --id <exact-id>` on the named recipient, using the ID from the outgoing command or the shared receipt. The receiver verifies that the file set and SHA-256 hashes match before enabling guarded writes.

Continue using one writer at a time, including direct edits and other apps. `finish` refuses while an integrated writer holds a local job lease. Let those jobs exit and retry the handoff. Stop manual edits before transferring as well. Keep optional dashboard and batch writes out of the live workspace until exercised separately. If doctor reports `autoRepairBlocked` on standby, wait for sync and let the current writer check missing files. If the host is offline or a transfer fails, retain the last verified copy and keep the standby read-only while you reconcile the source. Keep an independent, periodic data backup.

Enroll one installation per host name. Keep each installation's grant on that machine, outside Google Drive and cross-device backups. When replacing a device, retire its write access before enrolling a replacement. If a job failed after making changes, reconcile the tracker, status ledger, follow-ups, and affected artifact indexes before handing off. A matching snapshot verifies the transferred files and their contents.
