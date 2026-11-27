import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initializeLiveDataHandoff, LIVE_DATA_MARKER } from '../lib/live-data-handoff.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const fixtureTracker = [
  '# Applications Tracker',
  '',
  '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
  '|---|------|---------|------|-------|--------|-----|--------|-------|',
  '| 971 | 2026-05-01 | Routing Fixture | Data Lead | 4/5 | Applied | ❌ | [971](../reports/971-fixture.md) | https://example.com/jobs/fixture |',
  '',
].join('\n');

function makeFixture(t, trackerRelativePath = 'data/applications.md') {
  const tempRoot = realpathSync(tmpdir());
  const fixtureRoot = mkdtempSync(join(tempRoot, 'career-ops-routing-test-'));
  t.after(() => {
    const resolved = realpathSync(fixtureRoot);
    assert.equal(dirname(resolved), tempRoot);
    assert.ok(basename(resolved).startsWith('career-ops-routing-test-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const root = join(fixtureRoot, 'data-root');
  const cwd = join(fixtureRoot, 'separate-cwd');
  const trackerPath = join(root, trackerRelativePath);
  mkdirSync(cwd);
  mkdirSync(dirname(trackerPath), { recursive: true });
  writeFileSync(trackerPath, fixtureTracker);
  const env = { ...process.env, CAREER_OPS_ROOT: root };
  for (const key of ['CAREER_OPS_TRACKER', 'CAREER_OPS_TRACKER_LOCK', 'CAREER_OPS_PIPELINE',
    'CAREER_OPS_SCAN_HISTORY', 'CAREER_OPS_PDF_INDEX', 'CAREER_OPS_ADDITIONS',
    'CAREER_OPS_BATCH_STATE', 'CAREER_OPS_REPORTS_DIR', 'CAREER_OPS_FOLLOWUPS', 'CAREER_OPS_LIVE_WORKSPACE']) {
    delete env[key];
  }
  env.CAREER_OPS_LIVE_STATE_DIR = join(cwd, 'local-state');
  return { root, cwd, trackerPath: realpathSync(trackerPath), env };
}

function invoke(args, { cwd, env }) {
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 20_000 });
  assert.ifError(result.error);
  return result;
}

function run(args, fixture) {
  const result = invoke(args, fixture);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function markLiveFixture(fixture) {
  writeFileSync(join(fixture.root, LIVE_DATA_MARKER), JSON.stringify({
    version: 1,
    workspaceId: randomUUID(),
    initialHost: 'windows',
    peerHost: 'mac',
  }));
}

test('HTML CVs use the external data root and require the writer grant on a live root', (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.root, 'output'));
  writeFileSync(join(fixture.root, 'output', 'payload.json'), JSON.stringify({
    candidate: { name: 'Routing Fixture', email: 'fixture@example.com' },
    summary: 'Synthetic CV for checking file paths.',
    competencies: ['Testing'],
    experience: [{ company: 'Test Co', role: 'Engineer', dates: '2026', bullets: ['Built tests.'] }],
    education: [{ title: 'BSc', org: 'Test University', year: '2025' }],
    skills: [{ category: 'Tools', items: ['Node.js'] }],
  }));
  const build = join(repoRoot, 'build-cv-html.mjs');
  run([build, 'output/payload.json', 'output/fixture.html'], fixture);
  assert.match(readFileSync(join(fixture.root, 'output', 'fixture.html'), 'utf8'), /Routing Fixture/);
  assert.equal(existsSync(join(fixture.cwd, 'output')), false);

  initializeLiveDataHandoff(fixture.root, {
    stateDir: fixture.env.CAREER_OPS_LIVE_STATE_DIR, host: 'windows', peer: 'mac',
  });
  run([build, '--preview', 'output/payload.json'], fixture);
  assert.equal(existsSync(join(fixture.root, 'output', 'cv-preview.html')), true);
  const standby = { ...fixture, env: { ...fixture.env, CAREER_OPS_LIVE_STATE_DIR: join(fixture.cwd, 'standby') } };
  const blocked = invoke([build, 'output/payload.json', 'output/standby.html'], standby);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /read-only/);
  const escaped = invoke([build, 'output/payload.json', join(fixture.cwd, 'escaped.html')], fixture);
  assert.equal(escaped.status, 1);
  assert.match(escaped.stderr, /outside the live data root/);
  assert.equal(existsSync(join(fixture.root, 'output', 'standby.html')), false);
  assert.equal(existsSync(join(fixture.cwd, 'escaped.html')), false);
});

test('tracker writers and outcome preview honor an external data root without a tracker override', (t) => {
  const fixture = makeFixture(t);
  const statusCommand = [join(repoRoot, 'set-status.mjs'), '--row', '971', 'Interview', '--json'];
  const pdfCommand = [join(repoRoot, 'mark-pdf-ready.mjs'), '971', '--json'];
  assert.equal(run([...statusCommand, '--dry-run'], fixture).tracker, fixture.trackerPath);
  assert.equal(run([...pdfCommand, '--dry-run'], fixture).tracker, fixture.trackerPath);

  const outcome = run([join(repoRoot, 'outcome.mjs'), '971', 'interview_progress', '--dry-run', '--json'], fixture);
  assert.equal(outcome.num, 971);
  assert.equal(dirname(outcome.outcomeDir), join(fixture.root, 'data', 'outcomes'));
  assert.equal(existsSync(outcome.outcomeDir), false);

  assert.equal(run(statusCommand, fixture).statusLogged, true);
  assert.equal(run(pdfCommand, fixture).changed, true);
  assert.match(readFileSync(fixture.trackerPath, 'utf8'), /\| Interview \| ✅ \|/);
  assert.match(readFileSync(join(fixture.root, 'data', 'status-log.tsv'), 'utf8'), /Applied\tInterview/);
});

test('scanner dedup reads both the legacy tracker and an explicit absolute override', (t) => {
  const script = `
    import { companyRoleDedupKey, loadDedupSnapshot, loadSeenCompanyRoles, loadSeenUrls } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'scan.mjs')).href)};
    const url = 'https://example.com/jobs/fixture';
    const role = companyRoleDedupKey('Routing Fixture', 'Data Lead');
    const snapshot = loadDedupSnapshot();
    console.log(JSON.stringify({
      snapshot: snapshot.seen.has(url) && snapshot.seenCompanyRoles.has(role),
      urls: loadSeenUrls().seen.has(url),
      roles: loadSeenCompanyRoles().has(role),
    }));
  `;
  const expected = { snapshot: true, urls: true, roles: true };
  const legacy = makeFixture(t, 'applications.md');
  assert.deepEqual(run(['--input-type=module', '-e', script], legacy), expected);
  const override = makeFixture(t, 'separate-applications.md');
  override.env.CAREER_OPS_TRACKER = override.trackerPath;
  assert.deepEqual(run(['--input-type=module', '-e', script], override), expected);
});

test('an unenrolled live replica rejects tracker and scan writes but permits a tracker preview', (t) => {
  const fixture = makeFixture(t);
  markLiveFixture(fixture);
  const status = [join(repoRoot, 'set-status.mjs'), '--row', '971', 'Interview', '--json'];
  assert.equal(run([...status, '--dry-run'], fixture).tracker, fixture.trackerPath);
  for (const args of [
    status,
    [join(repoRoot, 'mark-pdf-ready.mjs'), '971', '--json'],
    [join(repoRoot, 'outcome.mjs'), '971', 'interview_progress', '--json'],
  ]) {
    const result = invoke(args, fixture);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, 'live-data-write-blocked');
  }
  const scan = invoke([join(repoRoot, 'scan.mjs')], fixture);
  assert.equal(scan.status, 1);
  assert.match(scan.stderr, /Live data is read-only here/);
  const auditDir = join(fixture.root, 'raw-audit');
  const manual = invoke([join(repoRoot, 'manual-websearch-scan.mjs'), `--out=${auditDir}`], fixture);
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /Keep manual scan audit output outside the live data root/);
  assert.equal(existsSync(auditDir), false);
  const syncedSibling = join(dirname(fixture.root), 'sibling-audit');
  const manualSibling = invoke([join(repoRoot, 'manual-websearch-scan.mjs'), `--out=${syncedSibling}`], {
    ...fixture,
    env: { ...fixture.env, CAREER_OPS_LIVE_SYNC_ROOT: dirname(fixture.root) },
  });
  assert.equal(manualSibling.status, 1);
  assert.match(manualSibling.stderr, /Keep manual scan audit output outside the live data root/);
  assert.equal(existsSync(syncedSibling), false);
  assert.equal(readFileSync(fixture.trackerPath, 'utf8'), fixtureTracker);
  assert.equal(existsSync(join(fixture.root, 'data', 'outcomes')), false);
});

test('PDF rendering rejects an escaping index and holds a live lease through browser cleanup', (t) => {
  const fixture = makeFixture(t);
  initializeLiveDataHandoff(fixture.root, {
    stateDir: fixture.env.CAREER_OPS_LIVE_STATE_DIR, host: 'windows', peer: 'mac',
  });
  const output = join(fixture.root, 'output', 'fixture.pdf');
  const escapedIndex = join(fixture.cwd, 'escaped-index.tsv');
  const script = `
    import assert from 'node:assert/strict';
    import { finishLiveDataHandoff } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'lib', 'live-data-handoff.mjs')).href)};
    import { renderHtmlToPdf } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'generate-pdf.mjs')).href)};
    const root = process.env.CAREER_OPS_ROOT;
    const output = ${JSON.stringify(output)};
    process.env.CAREER_OPS_PDF_INDEX = ${JSON.stringify(escapedIndex)};
    let launched = false;
    await assert.rejects(renderHtmlToPdf('<html></html>', output, {
      launchBrowser: async () => { launched = true; },
    }), /outside the live data root/);
    assert.equal(launched, false);
    delete process.env.CAREER_OPS_PDF_INDEX;
    const finish = () => finishLiveDataHandoff(root, { to: 'mac' });
    let startCleanup;
    const cleaning = new Promise(resolve => { startCleanup = resolve; });
    let endCleanup;
    const cleanupDone = new Promise(resolve => { endCleanup = resolve; });
    const render = renderHtmlToPdf('<html></html>', output, {
      launchBrowser: async () => ({
        newPage: async () => { throw new Error('fixture page failure'); },
        close: async () => { startCleanup(); await cleanupDone; },
      }),
    });
    await cleaning;
    assert.throws(finish, /write lease.*active/);
    endCleanup();
    await assert.rejects(render, /fixture page failure/);
    assert.equal(finish().mode, 'read-only');
  `;
  const result = invoke(['--input-type=module', '-e', script], fixture);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(existsSync(escapedIndex), false);
  assert.equal(existsSync(output), false);
});

test('a report reservation and release use the workspace of the explicitly selected tracker', (t) => {
  const fixture = makeFixture(t);
  const decoy = makeFixture(t);
  fixture.env.CAREER_OPS_ROOT = decoy.root;
  fixture.env.CAREER_OPS_TRACKER = fixture.trackerPath;
  const command = join(repoRoot, 'reserve-report-num.mjs');
  const reservation = invoke([command], fixture);
  assert.equal(reservation.status, 0, reservation.stderr);
  assert.equal(reservation.stdout.trim(), '972');
  const sentinel = join(fixture.root, 'reports', '972-RESERVED.md');
  assert.equal(existsSync(sentinel), true);
  assert.equal(existsSync(join(decoy.root, 'reports')), false);
  const release = invoke([command, '--release', '972'], fixture);
  assert.equal(release.status, 0, release.stderr);
  assert.equal(existsSync(sentinel), false);
});

test('a live standby cannot merge, reserve, clean up, archive, or edit user-layer files', (t) => {
  const fixture = makeFixture(t);
  markLiveFixture(fixture);
  const reports = join(fixture.root, 'reports');
  mkdirSync(reports);
  const sentinel = join(reports, '972-RESERVED.md');
  writeFileSync(sentinel, '');
  utimesSync(sentinel, new Date(0), new Date(0));
  const cv = join(fixture.root, 'cv.md');
  const cvText = '# CV\n\n## Projects\n\n- Existing project\n';
  writeFileSync(cv, cvText);
  const payload = join(fixture.cwd, 'payload.json');
  writeFileSync(payload, JSON.stringify({
    cv: { section: 'Projects', dedupKey: 'Fixture', entry: '- Fixture' },
  }));

  const merge = join(repoRoot, 'merge-tracker.mjs');
  const preview = invoke([merge, '--dry-run', '--verify'], fixture);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(existsSync(join(fixture.root, 'batch')), false);

  for (const [script, ...args] of [
    ['merge-tracker.mjs', '--verify'],
    ['reserve-report-num.mjs'],
    ['reserve-report-num.mjs', '--release', '972'],
    ['reserve-report-num.mjs', '--gc'],
    ['archive-posting.mjs', 'http://127.0.0.1'],
    ['add-entry.mjs', payload],
    ['followup-seed.mjs', '971'],
  ]) {
    const result = invoke([join(repoRoot, script), ...args], fixture);
    assert.equal(result.status, 1, `${script} ${args[0] ?? ''}`);
    assert.match(result.stderr, /Live data is read-only here/, `${script} ${args[0] ?? ''}`);
  }
  assert.equal(existsSync(sentinel), true);
  assert.equal(existsSync(join(fixture.root, 'batch')), false);
  assert.equal(existsSync(join(fixture.root, 'jds')), false);
  assert.equal(existsSync(join(fixture.root, 'data', 'follow-ups.md')), false);
  assert.equal(readFileSync(cv, 'utf8'), cvText);
});
