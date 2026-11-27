import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { finishLiveDataHandoff, initializeLiveDataHandoff } from '../lib/live-data-handoff.mjs';
import { acquireTrackerLock, trackerLockDirFor } from '../tracker-utils.mjs';

test('a status writer waiting for the tracker lock still blocks a live handoff', async () => {
  const tmp = realpathSync(tmpdir());
  const box = mkdtempSync(join(tmp, 'career-ops-active-lease-'));
  const root = join(box, 'data-root');
  const tracker = join(root, 'data', 'applications.md');
  const stateDir = join(box, 'writer-state');
  let lock, child, completion;
  try {
    mkdirSync(dirname(tracker), { recursive: true });
    writeFileSync(tracker, [
      '# Applications Tracker', '',
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
      '|---|------|---------|------|-------|--------|-----|--------|-------|',
      '| 1 | 2026-06-01 | Test Co | Test Role | 4/5 | Applied | ❌ | — | Fixture |',
      '',
    ].join('\n'));
    initializeLiveDataHandoff(root, { stateDir, host: 'windows', peer: 'mac' });
    lock = await acquireTrackerLock(trackerLockDirFor(tracker), { tracker });

    const env = { ...process.env };
    for (const name of Object.keys(env)) if (name.startsWith('CAREER_OPS_')) delete env[name];
    child = spawn(process.execPath, [
      fileURLToPath(new URL('../set-status.mjs', import.meta.url)), '--row', '1', 'Interview', '--json',
    ], {
      cwd: box,
      env: { ...env, CAREER_OPS_ROOT: root, CAREER_OPS_LIVE_STATE_DIR: stateDir, CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: '12000' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    completion = new Promise((resolve) => {
      child.once('error', (error) => resolve({ code: null, stderr: error.message }));
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
    let admitted = false;
    for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
      const directory = readdirSync(stateDir).find((name) => name.endsWith('.writers'));
      if (directory && readdirSync(join(stateDir, directory)).some((name) => name.endsWith('.json'))) {
        admitted = true;
        break;
      }
      await setTimeout(40);
    }
    assert.equal(admitted, true, 'status writer never acquired its live job lease');
    assert.throws(() => finishLiveDataHandoff(root, { stateDir, to: 'mac' }), /write lease.*active/);
    assert.match(readFileSync(tracker, 'utf8'), /\| Applied \|/);

    await lock.release();
    lock = null;
    const result = await completion;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).statusLogged, true);
    assert.match(readFileSync(tracker, 'utf8'), /\| Interview \|/);
    assert.ok(finishLiveDataHandoff(root, { stateDir, to: 'mac' }).id);
  } finally {
    if (lock) await lock.release();
    if (child && child.exitCode === null) child.kill();
    if (completion) await completion;
    const target = realpathSync(box);
    assert.equal(dirname(target), tmp);
    assert.match(basename(target), /^career-ops-active-lease-/);
    rmSync(target, { recursive: true, force: true });
  }
});
