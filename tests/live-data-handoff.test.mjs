import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rmSync } from './helpers.mjs';
import {
  acquireLiveDataWriteLease, activateDirectLiveData, assertLiveDataWriteAllowed, enrollLiveDataHandoff, finishLiveDataHandoff, initializeLiveDataHandoff,
  isLiveDataRoot, LIVE_DATA_MARKER, LIVE_DATA_RECEIPT, liveDataStatus, prepareLiveDataHandoff, reclaimLiveDataHandoff,
  resumeLiveDataHandoff,
} from '../lib/live-data-handoff.mjs';

const cli = fileURLToPath(new URL('../live-data-handoff.mjs', import.meta.url));
const trackerCli = fileURLToPath(new URL('../tracker.mjs', import.meta.url));
const handoffModule = new URL('../lib/live-data-handoff.mjs', import.meta.url).href;
const TRACKER = 'data/applications.md';
const PDF = 'output/example.pdf';

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const temp = realpathSync(mkdtempSync(join(parent, 'career-live-handoff-')));
  t.after(() => {
    const child = relative(parent, temp);
    assert.ok(child.startsWith('career-live-handoff-') && !child.includes(sep));
    rmSync(temp, { recursive: true, force: true });
  });
  const windows = join(temp, 'Windows mount', 'My Drive', 'career-ops');
  const mac = join(temp, 'Mac mount', 'My Drive', 'career-ops');
  for (const root of [windows, mac]) {
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'output'));
    mkdirSync(join(root, 'reports'));
    writeFileSync(join(root, TRACKER), '# Synthetic tracker\n');
    writeFileSync(join(root, PDF), 'fixture PDF bytes');
  }
  return {
    windows, mac,
    windowsState: { stateDir: join(temp, 'windows-local') },
    macState: { stateDir: join(temp, 'mac-local') },
  };
}

function syncFile(from, to, path) {
  writeFileSync(join(to, path), readFileSync(join(from, path)));
}

test('unmarked roots retain current behavior unless the expected live workspace is pinned', (t) => {
  const { windows, windowsState } = fixture(t);
  assert.equal(isLiveDataRoot(windows), false);
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(windows, windowsState));
  const release = acquireLiveDataWriteLease(windows, windowsState);
  release();
  assert.equal(existsSync(windowsState.stateDir), false);
  assert.throws(() => assertLiveDataWriteAllowed(windows, { ...windowsState, workspaceId: 'expected' }), /expected live workspace/);
  assert.throws(() => acquireLiveDataWriteLease(windows, { ...windowsState, workspaceId: 'expected' }), /expected live workspace/);
  writeFileSync(join(windows, LIVE_DATA_MARKER), 'null');
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /Expected a JSON object/);
});

test('nested live writes drain before a handoff, and new writes are denied after it', (t) => {
  const { windows, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const first = acquireLiveDataWriteLease(windows, windowsState);
  const second = acquireLiveDataWriteLease(windows, windowsState);
  const finish = () => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  try {
    assert.throws(finish, /2 live-data write lease/);
    assert.throws(() => prepareLiveDataHandoff(windows, { ...windowsState, to: 'mac' }), /2 live-data write lease/);
    assert.equal(existsSync(join(windows, LIVE_DATA_RECEIPT)), false);
    assert.equal(liveDataStatus(windows, windowsState).mode, 'write');
    first();
    first();
    assert.throws(finish, /1 live-data write lease/);
    writeFileSync(join(windows, TRACKER), '# Last admitted write\n');
  } finally {
    first();
    second();
  }
  assert.equal(finish().mode, 'read-only');
  assert.throws(() => acquireLiveDataWriteLease(windows, windowsState), /read-only/);
});

test('explicit direct activation admits two pinned installations without enrollment or a receipt', (t) => {
  const { windows, mac, windowsState, macState } = fixture(t);
  const { workspaceId } = initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const markerBefore = readFileSync(join(windows, LIVE_DATA_MARKER), 'utf8');
  const activate = () => activateDirectLiveData(windows, { ...windowsState, workspace: workspaceId, confirm: true });
  syncFile(windows, mac, LIVE_DATA_MARKER);
  assert.throws(() => assertLiveDataWriteAllowed(mac, { ...macState, workspaceId }), /read-only/);
  assert.throws(() => activateDirectLiveData(windows, { ...windowsState, workspace: workspaceId }), /--confirm/);
  const release = acquireLiveDataWriteLease(windows, windowsState);
  try {
    assert.throws(activate, /write lease/);
    assert.equal(readFileSync(join(windows, LIVE_DATA_MARKER), 'utf8'), markerBefore);
  } finally {
    release();
  }
  assert.equal(activate().admission, 'direct');
  assert.equal(activate().admission, 'direct');
  assert.deepEqual(JSON.parse(readFileSync(join(windows, LIVE_DATA_MARKER), 'utf8')), { version: 2, workspaceId });
  syncFile(windows, mac, LIVE_DATA_MARKER);
  writeFileSync(join(mac, LIVE_DATA_RECEIPT), 'obsolete receipt');
  assert.equal(liveDataStatus(mac, macState).mode, 'read-only');
  assert.throws(() => acquireLiveDataWriteLease(mac, macState), /Pin the live workspace ID/);
  assert.throws(() => prepareLiveDataHandoff(windows, { ...windowsState, to: 'mac' }), /uses direct writes/);

  const tracker = [
    '# Synthetic tracker', '',
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
    '|---|------|---------|------|-------|--------|-----|--------|-------|',
    '| 1 | 2026-11-30 | Fixture | Test role | 4/5 | Applied | ❌ | — | — |',
    '',
  ].join('\n');
  writeFileSync(join(windows, TRACKER), tracker);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('CAREER_OPS_')) delete env[key];
  const run = (script, args, root, { stateDir }, extra = {}) => spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...env, CAREER_OPS_ROOT: root, CAREER_OPS_LIVE_STATE_DIR: stateDir,
      CAREER_OPS_LIVE_WORKSPACE: workspaceId, ...extra },
    encoding: 'utf8',
  });
  const setStatus = fileURLToPath(new URL('../set-status.mjs', import.meta.url));
  const first = run(setStatus, ['--row', '1', 'Interview', '--json'], windows, windowsState);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  syncFile(windows, mac, TRACKER);
  syncFile(windows, mac, 'data/status-log.tsv');
  const second = run(setStatus, ['--row', '1', 'Offer', '--json'], mac, macState);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.match(readFileSync(join(mac, TRACKER), 'utf8'), /\| Offer \|/);
  assert.match(readFileSync(join(mac, 'data/status-log.tsv'), 'utf8'), /Interview\tOffer/);
  assert.equal(existsSync(macState.stateDir), false);

  const outside = run(cli, ['check', '--target', join(windows, TRACKER)], mac, macState);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /outside the live data root/);
  const override = run(cli, ['check'], mac, macState, { CAREER_OPS_TRACKER: join(windows, TRACKER) });
  assert.equal(override.status, 1);
  assert.match(override.stderr, /live tracker must be data\/applications.md/);
  const localDb = run('--input-type=module', ['-e', `
    import { liveDataLocalFilePath } from ${JSON.stringify(handoffModule)};
    console.log(liveDataLocalFilePath(process.env.CAREER_OPS_ROOT, 'tracker.sqlite'));
  `], mac, macState);
  assert.equal(localDb.status, 0, localDb.stderr);
  assert.equal(localDb.stdout.trim(), join(macState.stateDir, workspaceId + '-tracker.sqlite'));
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    const refresh = run(trackerCli, ['sync'], mac, macState);
    assert.equal(refresh.status, 0, refresh.stderr || refresh.stdout);
    assert.equal(existsSync(join(macState.stateDir, workspaceId + '-applications.db')), true);
    assert.equal(existsSync(join(mac, 'data', 'applications.db')), false);
  }
});

test('handoff observes another process and reaps only a known dead writer', { timeout: 10_000 }, async (t) => {
  const { windows, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const finish = () => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  const source = `
    import { acquireLiveDataWriteLease } from ${JSON.stringify(handoffModule)};
    const [root, stateDir] = process.argv.slice(1);
    acquireLiveDataWriteLease(root, { stateDir });
    console.log('ready');
    process.stdin.resume();
    process.stdin.once('end', () => process.exit(0));
  `;
  const env = { ...process.env, CAREER_OPS_ROOT: windows, CAREER_OPS_LIVE_STATE_DIR: windowsState.stateDir };
  delete env.CAREER_OPS_LIVE_WORKSPACE;
  delete env.CAREER_OPS_LIVE_SYNC_ROOT;

  async function startWriter() {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, windows, windowsState.stateDir], { env });
    const closed = once(child, 'close');
    await Promise.race([
      once(child.stdout, 'data').then(([data]) => assert.equal(data.toString().trim(), 'ready')),
      closed.then(([code]) => assert.fail('Writer exited before admission: ' + code)),
    ]);
    return { child, closed };
  }

  const running = await startWriter();
  try {
    assert.throws(finish, /1 live-data write lease/);
  } finally {
    running.child.stdin.end();
    assert.equal((await running.closed)[0], 0);
  }
  const directory = join(windowsState.stateDir, readdirSync(windowsState.stateDir).find((name) => name.endsWith('.writers')));
  assert.deepEqual(readdirSync(directory), []);

  const interrupted = await startWriter();
  interrupted.child.kill('SIGKILL');
  await interrupted.closed;
  assert.equal(readdirSync(directory).length, 1);
  const ambiguous = join(directory, 'unknown-record');
  writeFileSync(ambiguous, 'needs inspection');
  assert.throws(finish, /unexpected.*writer lease metadata/);
  assert.equal(existsSync(ambiguous), true);
  unlinkSync(ambiguous);
  assert.equal(finish().mode, 'read-only');
  assert.deepEqual(readdirSync(directory), []);
});

test('both computers can hand off once after exact bytes, recipient and receipt are verified', (t) => {
  const { windows, mac, windowsState, macState } = fixture(t);
  assert.throws(() => initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows' }), /distinct lowercase/);
  const setup = initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  assert.equal(isLiveDataRoot(windows), true);
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(windows, { ...windowsState, workspaceId: setup.workspaceId }));
  syncFile(windows, mac, LIVE_DATA_MARKER);
  enrollLiveDataHandoff(mac, { ...macState, host: 'mac' });
  assert.throws(() => assertLiveDataWriteAllowed(mac, macState), /read-only/);
  assert.throws(() => finishLiveDataHandoff(windows, { ...windowsState, to: 'unknown' }), /other computer/);

  writeFileSync(join(windows, TRACKER), '# Changed synthetic tracker\n');
  writeFileSync(join(windows, 'output', 'round-trip.html'), 'new linked output');
  const transfer = finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  assert.equal(liveDataStatus(windows, windowsState).mode, 'read-only');
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /read-only/);
  assert.throws(() => resumeLiveDataHandoff(windows, { ...windowsState, id: transfer.id }), /stale/);

  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }), /stale/);
  syncFile(windows, mac, LIVE_DATA_RECEIPT);
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: '00000000-0000-0000-0000-000000000000' }), /stale/);
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }), /incomplete or changed/);
  syncFile(windows, mac, TRACKER);
  syncFile(windows, mac, 'output/round-trip.html');
  writeFileSync(join(mac, 'layout-conflicted-copy.md'), 'unexpected file');
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }), /layout-conflicted-copy/);
  unlinkSync(join(mac, 'layout-conflicted-copy.md'));
  writeFileSync(join(mac, '.DS_Store'), 'platform housekeeping');
  assert.equal(resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }).mode, 'write');
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(mac, macState));
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }), /already active/);

  unlinkSync(join(mac, PDF));
  const returned = finishLiveDataHandoff(mac, { ...macState, to: 'windows' });
  syncFile(mac, windows, LIVE_DATA_RECEIPT);
  assert.throws(() => resumeLiveDataHandoff(windows, { ...windowsState, id: returned.id }), /example.pdf/);
  unlinkSync(join(windows, PDF));
  assert.equal(resumeLiveDataHandoff(windows, { ...windowsState, id: returned.id }).mode, 'write');
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: transfer.id }), /stale/);
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(windows, windowsState));
});

test('either sender can reclaim its unpublished handoff and stale finalization fails', (t) => {
  const { windows, mac, windowsState, macState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  syncFile(windows, mac, LIVE_DATA_MARKER);
  enrollLiveDataHandoff(mac, { ...macState, host: 'mac' });

  const first = prepareLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  assert.equal(liveDataStatus(windows, windowsState).prepared.id, first.id);
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /Reclaim or finalize/);
  assert.equal(existsSync(join(windows, LIVE_DATA_RECEIPT)), false);
  assert.throws(() => reclaimLiveDataHandoff(windows, {
    ...windowsState, id: '00000000-0000-0000-0000-000000000000',
  }), /unpublished/);
  assert.throws(() => reclaimLiveDataHandoff(mac, { ...macState, id: first.id }), /unpublished/);
  assert.equal(reclaimLiveDataHandoff(windows, { ...windowsState, id: first.id }).mode, 'write');
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(windows, windowsState));
  assert.throws(() => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac', id: first.id }), /prepared handoff UUID/);

  const second = prepareLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  assert.throws(() => resumeLiveDataHandoff(mac, { ...macState, id: second.id }), /stale/);
  assert.throws(() => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' }), /prepared handoff UUID/);
  assert.equal(finishLiveDataHandoff(windows, { ...windowsState, to: 'mac', id: second.id }).id, second.id);
  assert.throws(() => reclaimLiveDataHandoff(windows, { ...windowsState, id: second.id }), /unpublished/);
  syncFile(windows, mac, LIVE_DATA_RECEIPT);
  resumeLiveDataHandoff(mac, { ...macState, id: second.id });

  const returned = prepareLiveDataHandoff(mac, { ...macState, to: 'windows' });
  assert.equal(liveDataStatus(mac, macState).handoff.id, second.id);
  assert.equal(reclaimLiveDataHandoff(mac, { ...macState, id: returned.id }).mode, 'write');
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(mac, macState));
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /read-only/);
});

test('finalization can be retried but cannot be reclaimed when publication is uncertain', (t) => {
  const { windows, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const { id } = prepareLiveDataHandoff(windows, { ...windowsState, to: 'mac' });
  const receiptPath = join(windows, LIVE_DATA_RECEIPT);
  finishLiveDataHandoff(windows, { ...windowsState, to: 'mac', id });

  // Restore the local journal from the point before publication and hide the
  // receipt from the sender. It could already have reached another device.
  const statePath = join(windowsState.stateDir, readdirSync(windowsState.stateDir).find(name => name.endsWith('.json')));
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.pending = JSON.parse(readFileSync(receiptPath, 'utf8'));
  writeFileSync(statePath, JSON.stringify(state));
  unlinkSync(receiptPath);

  const status = liveDataStatus(windows, windowsState);
  assert.equal(status.pendingPublication, true);
  assert.deepEqual(status.finalizing, { id, to: 'mac' });
  assert.throws(() => reclaimLiveDataHandoff(windows, { ...windowsState, id }), /unpublished/);
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /read-only/);
  assert.equal(finishLiveDataHandoff(windows, { ...windowsState, to: 'mac', id }).id, id);
  assert.equal(liveDataStatus(windows, windowsState).pendingPublication, false);
});

test('incomplete operations and machine-local artifacts block release without removing the grant', (t) => {
  const { windows, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  for (const path of ['data/pipeline.md.pending-scan.json', 'reports/003-RESERVED.md', '.env.local', '.envrc', '.career-ops-live (conflict).json',
    'output/.career-ops-render-00000000-0000-0000-0000-000000000000.html',
    'data/.applications.md.123.456.00000000-0000-0000-0000-000000000000.tmp']) {
    writeFileSync(join(windows, path), 'fixture exclusion');
    assert.throws(() => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' }), /pending work|machine-local|unexpected live handoff metadata/);
    assert.equal(liveDataStatus(windows, windowsState).mode, 'write');
    unlinkSync(join(windows, path));
  }
});

test('approved writers cannot target another tracker, escape the live root or ignore a vanished marker', (t) => {
  const { windows, mac, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  assert.doesNotThrow(() => assertLiveDataWriteAllowed(windows, {
    ...windowsState, trackerPath: join(windows, TRACKER), targets: [join(windows, 'output', 'future.pdf')],
  }));
  assert.throws(() => assertLiveDataWriteAllowed(windows, {
    ...windowsState, trackerPath: join(mac, TRACKER),
  }), /The live tracker must be/);
  assert.throws(() => assertLiveDataWriteAllowed(windows, {
    ...windowsState, targets: [join(mac, 'output', 'future.pdf')],
  }), /outside the live data root/);
  unlinkSync(join(windows, LIVE_DATA_MARKER));
  assert.throws(() => assertLiveDataWriteAllowed(windows, windowsState), /does not match/);
});

test('a Windows junction or POSIX symlink does not bypass the live path boundaries', (t) => {
  const { windows, mac, windowsState } = fixture(t);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const escape = join(windows, 'escape');
  const alias = join(windowsState.stateDir, 'inside-drive');
  try {
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(join(mac, 'output'), escape, kind);
    symlinkSync(join(windows, 'data'), alias, kind);
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Current filesystem or permissions do not allow junctions or symlinks');
    return;
  }
  assert.throws(() => assertLiveDataWriteAllowed(windows, {
    ...windowsState, targets: [join(escape, 'future.pdf')],
  }), /outside the live data root/);
  assert.throws(() => assertLiveDataWriteAllowed(windows, {
    ...windowsState, stateDir: alias,
  }), /STATE_DIR outside the synced folder/);
  assert.throws(() => finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' }), /plain files and directories/);
});

test('the public CLI uses the configured workspace and the per-computer state directory', (t) => {
  const { windows, windowsState } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CAREER_OPS_ROOT: windows, CAREER_OPS_LIVE_STATE_DIR: windowsState.stateDir },
  });
  assert.equal(JSON.parse(run('status').stdout).mode, 'unconfigured');
  assert.deepEqual(JSON.parse(run('check').stdout), { ok: true });
  const initiated = run('init', '--host', 'windows', '--peer', 'mac');
  assert.equal(initiated.status, 0, initiated.stderr);
  assert.equal(JSON.parse(initiated.stdout).mode, 'write');
  assert.equal(run('check', '--target', join(windows, 'output', 'fixture.md')).status, 0);
  const outside = run('check', '--target', join(dirname(windows), 'another-project', 'fixture.md'));
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /outside the live data root/);
  const prepared = JSON.parse(run('prepare', '--to', 'mac').stdout);
  assert.equal(prepared.mode, 'read-only');
  assert.equal(JSON.parse(run('reclaim', '--id', prepared.id).stdout).mode, 'write');
  const next = JSON.parse(run('prepare', '--to', 'mac').stdout);
  const finished = run('finish', '--to', 'mac', '--id', next.id);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(JSON.parse(finished.stdout).to, 'mac');
  assert.equal(JSON.parse(run('status').stdout).mode, 'read-only');
  const denied = run('check');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /read-only/);
});

test('read-only tracker requests use a host-local DB and shared exports and deletes require the active grant', async (t) => {
  try {
    await import('node:sqlite');
  } catch {
    t.skip('node:sqlite unavailable in this Node build');
    return;
  }
  const { windows, windowsState } = fixture(t);
  const tracker = join(windows, TRACKER);
  const text = '# Applications\n\n' +
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
    '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
    '| 1 | 2026-11-27 | Fixture | Engineer | 4/5 | Evaluated | — | — | — |\n';
  writeFileSync(tracker, text);
  initializeLiveDataHandoff(windows, { ...windowsState, host: 'windows', peer: 'mac' });
  const env = { ...process.env, CAREER_OPS_ROOT: windows, CAREER_OPS_LIVE_STATE_DIR: windowsState.stateDir };
  delete env.CAREER_OPS_TRACKER_DB;
  delete env.CAREER_OPS_TRACKER;
  const run = (args, overrides = {}) => spawnSync(process.execPath, [trackerCli, ...args], {
    encoding: 'utf8', env: { ...env, ...overrides },
  });

  const activeExport = run(['export', '--out', tracker]);
  assert.equal(activeExport.status, 0, activeExport.stderr);
  assert.ok(readdirSync(windowsState.stateDir).some((file) => file.endsWith('.bak')));
  assert.equal(existsSync(tracker + '.bak'), false);
  finishLiveDataHandoff(windows, { ...windowsState, to: 'mac' });

  const check = run(['sync', '--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /no index written/);
  const query = run(['query', '--json']);
  assert.equal(query.status, 0, query.stderr);
  assert.match(query.stdout, /Fixture/);
  assert.ok(readdirSync(windowsState.stateDir).some((file) => file.endsWith('-applications.db')));
  assert.equal(existsSync(join(windows, 'data', 'applications.db')), false);
  assert.equal(run(['delete', '--num', '1', '--dry-run']).status, 0);

  for (const db of [join(windows, 'data', 'misplaced.db'), join(dirname(windows), 'sibling.db')]) {
    const misplaced = run(['query', '--json'], { CAREER_OPS_TRACKER_DB: db });
    assert.equal(misplaced.status, 1);
    assert.match(misplaced.stderr, /outside the synced folder/);
    assert.equal(existsSync(db), false);
  }
  const explicitLocal = join(windowsState.stateDir, 'explicit.db');
  const localQuery = run(['query', '--json'], { CAREER_OPS_TRACKER_DB: explicitLocal });
  assert.equal(localQuery.status, 0, localQuery.stderr);
  assert.equal(existsSync(explicitLocal), true);

  const before = readFileSync(tracker, 'utf8');
  const deletion = run(['delete', '--num', '1']);
  assert.equal(deletion.status, 1);
  assert.match(deletion.stderr, /read-only/);
  for (const out of [tracker, join(windows, 'output', 'denied-export.md')]) {
    const forbidden = run(['export', '--out', out]);
    assert.equal(forbidden.status, 1);
    assert.match(forbidden.stderr, /read-only/);
  }
  assert.equal(readFileSync(tracker, 'utf8'), before);
  assert.equal(existsSync(join(windows, 'output', 'denied-export.md')), false);
  const hostExport = join(windowsState.stateDir, 'local-export.md');
  const permitted = run(['export', '--out', hostExport]);
  assert.equal(permitted.status, 0, permitted.stderr);
  assert.match(readFileSync(hostExport, 'utf8'), /Fixture/);
});
