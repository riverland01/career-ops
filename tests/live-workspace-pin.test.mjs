import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';

test('the checkout pin prevents missing pointers and overrides from falling back to other roots', (t) => {
  const tmp = realpathSync(tmpdir());
  const box = mkdtempSync(join(tmp, 'career-ops-pin-test-'));
  t.after(() => {
    const target = realpathSync(box);
    assert.equal(dirname(target), tmp);
    assert.match(basename(target), /^career-ops-pin-test-/);
    rmSync(target, { recursive: true, force: true });
  });

  const checkout = join(box, 'checkout');
  const workspace = join(box, 'workspace');
  const alternate = join(box, 'alternate');
  for (const folder of [checkout, workspace, alternate]) mkdirSync(folder);
  mkdirSync(join(checkout, 'lib'));
  copyFileSync(new URL('../path-resolver.mjs', import.meta.url), join(checkout, 'path-resolver.mjs'));
  copyFileSync(new URL('../lib/live-data-handoff.mjs', import.meta.url), join(checkout, 'lib', 'live-data-handoff.mjs'));
  const runner = join(checkout, 'root.mjs');
  writeFileSync(runner, "import { getCareerOpsRoot } from './path-resolver.mjs'; console.log(getCareerOpsRoot());");
  const directCheck = join(checkout, 'check.mjs');
  writeFileSync(directCheck, "import { acquireLiveDataWriteLease } from './lib/live-data-handoff.mjs'; acquireLiveDataWriteLease(process.argv[2]);");
  const env = { ...process.env };
  for (const name of ['CAREER_OPS_ROOT', 'CAREER_OPS_DATA_DIR', 'CAREER_OPS_LIVE_WORKSPACE']) delete env[name];
  const run = (settings) => spawnSync(process.execPath, [runner], {
    cwd: checkout, env: { ...env, ...settings }, encoding: 'utf8',
  });
  assert.equal(run().stdout.trim(), checkout);

  const pin = join(checkout, '.career-ops-workspace');
  const pointer = join(checkout, '.career-ops-data');
  const marker = join(workspace, '.career-ops-live.json');
  const workspaceId = randomUUID();
  writeFileSync(pin, workspaceId + '\n');
  const missingPointer = run();
  assert.equal(missingPointer.status, 1);
  assert.match(missingPointer.stderr, /Cannot verify the pinned live workspace/);
  const directFallback = spawnSync(process.execPath, [directCheck, alternate], {
    cwd: checkout, env, encoding: 'utf8',
  });
  assert.equal(directFallback.status, 1);
  assert.match(directFallback.stderr, /not the expected live workspace/);

  writeFileSync(pointer, '../workspace\n');
  writeFileSync(marker, JSON.stringify({ version: 1, workspaceId }));
  const correct = run();
  assert.equal(correct.status, 0, correct.stderr);
  assert.equal(correct.stdout.trim(), workspace);
  writeFileSync(marker, JSON.stringify({ version: 2, workspaceId }));
  assert.equal(run().stdout.trim(), workspace);

  writeFileSync(join(alternate, '.career-ops-live.json'), JSON.stringify({ version: 1, workspaceId: randomUUID() }));
  const wrongOverride = run({ CAREER_OPS_ROOT: alternate });
  assert.equal(wrongOverride.status, 1);
  assert.match(wrongOverride.stderr, /not the expected live workspace/);

  writeFileSync(marker, '');
  const incomplete = run();
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /Cannot verify the pinned live workspace/);
});
