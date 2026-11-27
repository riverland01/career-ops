import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollLiveDataHandoff, initializeLiveDataHandoff } from '../lib/live-data-handoff.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const tracker = [
  '# Applications Tracker', '',
  '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
  '|---|------|---------|------|-------|--------|-----|--------|-------|',
  '| 42 | 2026-05-01 | Test Co | Engineer | 5/5 | Aplicado | ❌ | [42](../reports/42-test.md) | Test record |',
  '',
].join('\n');

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const box = mkdtempSync(join(temp, 'career-ops-standby-test-'));
  t.after(() => {
    const resolved = realpathSync(box);
    assert.equal(dirname(resolved), temp);
    assert.ok(basename(resolved).startsWith('career-ops-standby-test-'));
    rmSync(resolved, { recursive: true, force: true });
  });
  const root = join(box, 'shared');
  const writer = join(box, 'writer-state');
  const peer = join(box, 'peer-state');
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'applications.md'), tracker);
  const { workspaceId } = initializeLiveDataHandoff(root, { host: 'writer', peer: 'peer', stateDir: writer });
  enrollLiveDataHandoff(root, { host: 'peer', stateDir: peer });
  function run(script, args = [], { standby = true, otherEnv = {} } = {}) {
    const env = { ...process.env, CAREER_OPS_ROOT: root, CAREER_OPS_LIVE_STATE_DIR: standby ? peer : writer };
    for (const key of ['CAREER_OPS_TRACKER', 'CAREER_OPS_PDF_INDEX', 'CAREER_OPS_PIPELINE', 'CAREER_OPS_DATA_DIR', 'CAREER_OPS_LIVE_SYNC_ROOT']) delete env[key];
    env.CAREER_OPS_LIVE_WORKSPACE = workspaceId;
    const result = spawnSync(process.execPath, [join(repoRoot, script), ...args], {
      cwd: box, env: { ...env, ...otherEnv }, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    return result;
  }
  return { root, run, writer };
}

test('doctor diagnoses an incomplete live standby without copying or creating files', (t) => {
  const { root, run } = fixture(t);
  mkdirSync(join(root, 'modes'));

  const json = run('doctor.mjs', ['--json', '--cli', 'codex']);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.autoCopied, []);
  assert.equal(report.autoRepairBlocked, true);
  assert.ok(report.missing.includes('modes/_profile.md'));

  const full = run('doctor.mjs', ['--cli', 'codex']);
  assert.equal(full.status, 1, full.stdout || full.stderr);
  assert.match(full.stdout, /Live data is read-only/);
  for (const item of ['modes/_profile.md', 'voice-dna.md', 'data/pipeline.md', 'output', 'reports']) {
    assert.equal(existsSync(join(root, item)), false, item);
  }

  const active = run('doctor.mjs', ['--json', '--cli', 'codex'], { standby: false });
  assert.equal(active.status, 0, active.stderr);
  const activeReport = JSON.parse(active.stdout);
  assert.ok(activeReport.autoCopied.includes('modes/_profile.md'));
  assert.equal(activeReport.autoRepairBlocked, undefined);
});

test('doctor blocks standby onboarding when only a non-template prerequisite is missing', (t) => {
  const { root, run, writer } = fixture(t);
  mkdirSync(join(root, 'modes'));
  mkdirSync(join(root, 'config'));
  for (const file of ['modes/_profile.md', 'modes/_custom.md', 'modes/_brief.md', 'voice-dna.md']) {
    writeFileSync(join(root, file), 'Test personalization\n');
  }
  writeFileSync(join(root, 'config', 'profile.yml'), 'profile: {}\n');
  writeFileSync(join(root, 'portals.yml'), 'tracked_companies: []\n');
  const result = run('doctor.mjs', ['--json', '--cli', 'codex']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.missing, ['cv.md']);
  assert.deepEqual(report.autoCopied, []);
  assert.equal(report.autoRepairBlocked, true);
  assert.equal(existsSync(join(root, 'cv.md')), false);

  const wrongTarget = run('doctor.mjs', ['--json', '--target', writer]);
  assert.equal(wrongTarget.status, 1);
  assert.match(wrongTarget.stderr, /Cannot verify the pinned live workspace/);
  const slugs = run('fix-slugs.mjs', ['--fix', '--file', join(root, 'portals.yml')]);
  assert.equal(slugs.status, 1);
  assert.match(slugs.stderr, /Live data is read-only/);
  const assessment = run('assessment-log.mjs', ['add', '--company', 'Test Co', '--platform', 'Example', '--subject', 'Testing', '--score', '90']);
  assert.equal(assessment.status, 1);
  assert.match(assessment.stderr, /Live data is read-only/);
  assert.equal(existsSync(join(root, 'data', 'assessments.tsv')), false);
});

test('tracker and pipeline repairs refuse live standby writes and preserve previews', (t) => {
  const { root, run, writer } = fixture(t);
  const apps = join(root, 'data', 'applications.md');
  const pipeline = join(root, 'data', 'pipeline.md');
  const inbox = '# Pipeline\n\n## Pendientes\n\n- [ ] https://example.test/job | 2026-05-01 | Test Co | Engineer\n\n## Procesadas\n';
  writeFileSync(pipeline, inbox);
  mkdirSync(join(root, 'batch'));
  mkdirSync(join(root, 'reports'));
  writeFileSync(join(root, 'batch', 'batch-state.tsv'), '1\thttps://example.test/job\tcompleted\t-\t-\t42\t5\n');
  writeFileSync(join(root, 'data', 'pdf-index.tsv'), '42\ttest.pdf\n');
  writeFileSync(join(root, 'reports', '42-test.md'), '# Test report\n');

  for (const script of ['normalize-statuses.mjs', 'dedup-tracker.mjs', 'sync-pdf-flags.mjs', 'reconcile-pipeline.mjs']) {
    const denial = run(script);
    assert.equal(denial.status, 1, script);
    assert.match(denial.stderr, /Live data is read-only/, script);
    const preview = run(script, ['--dry-run']);
    assert.equal(preview.status, 0, preview.stderr || script);
  }
  const rank = run('rank-pipeline.mjs', ['--cli', 'fixture-only-no-agent']);
  assert.equal(rank.status, 1, rank.stdout);
  assert.match(rank.stderr, /Live data is read-only/);
  assert.equal(readFileSync(apps, 'utf8'), tracker);
  assert.equal(readFileSync(pipeline, 'utf8'), inbox);

  const normalize = run('normalize-statuses.mjs', [], { standby: false });
  assert.equal(normalize.status, 0, normalize.stderr);
  assert.match(readFileSync(apps, 'utf8'), /Applied/);
  const sync = run('sync-pdf-flags.mjs', [], { standby: false });
  assert.equal(sync.status, 0, sync.stderr);
  assert.match(readFileSync(apps, 'utf8'), /✅/);
  const reconcile = run('reconcile-pipeline.mjs', [], { standby: false });
  assert.equal(reconcile.status, 0, reconcile.stderr);
  assert.match(readFileSync(pipeline, 'utf8'), /- \[x\] \[42\]/);
  assert.equal(existsSync(`${apps}.bak`), false);
  assert.equal(existsSync(`${pipeline}.pre-reconcile.bak`), false);
  assert.equal(existsSync(`${pipeline}.lock`), false);
  assert.ok(readdirSync(writer).some(name => name.endsWith('-normalize-applications.md.bak')));
  assert.ok(readdirSync(writer).some(name => name.endsWith('-pipeline.pre-reconcile.bak')));
});

test('optional scanners that place diagnostics in the data root stop before live work', (t) => {
  const { root, run } = fixture(t);
  for (const script of ['scan-ats-full.mjs', 'scan-interamt.mjs']) {
    const result = run(script, ['--dry-run'], { standby: false });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /live Drive data root|separate local data root/);
  }
  assert.deepEqual(readdirSync(join(root, 'data')), ['applications.md']);
});
