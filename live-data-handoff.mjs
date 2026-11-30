#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import {
  activateDirectLiveData, assertLiveDataWriteAllowed, enrollLiveDataHandoff, finishLiveDataHandoff, initializeLiveDataHandoff,
  liveDataStatus, prepareLiveDataHandoff, reclaimLiveDataHandoff, resumeLiveDataHandoff,
  requireStandaloneDataRoot,
} from './lib/live-data-handoff.mjs';

const USAGE = [
  'Usage: node live-data-handoff.mjs status',
  '       node live-data-handoff.mjs check [--target FILE]...',
  '       node live-data-handoff.mjs activate-direct --workspace <exact-workspace-id> --confirm',
  '       node live-data-handoff.mjs check-standalone [--checkout-only]',
  '',
  'Legacy commands for version 1 workspaces:',
  '       node live-data-handoff.mjs init --host windows --peer mac',
  '       node live-data-handoff.mjs enroll --host mac',
  '       node live-data-handoff.mjs prepare --to mac',
  '       node live-data-handoff.mjs reclaim --id <prepared-handoff-id>',
  '       node live-data-handoff.mjs finish --to mac [--id <prepared-handoff-id>]',
  '       node live-data-handoff.mjs resume --id <exact-handoff-id>',
  '',
  'Set CAREER_OPS_ROOT or a checkout-local .career-ops-data to the shared data root.',
  'Store CAREER_OPS_LIVE_STATE_DIR outside Drive. It defaults to ~/.career-ops/live-data.',
  'Initialize only once on the first writer. Enroll the peer on its own computer.',
  'A prepared handoff can be reclaimed on the sender until it is finalized.',
  'Stop all writes before finish. Wait for Drive on both computers before resume.',
].join('\n');

const ACTIONS = {
  status: [liveDataStatus, {}],
  check: [checkWrite, { target: { type: 'string', multiple: true } }],
  'activate-direct': [activateDirectLiveData, { workspace: { type: 'string' }, confirm: { type: 'boolean' } }],
  'check-standalone': [checkStandalone, { 'checkout-only': { type: 'boolean' } }],
  init: [initializeLiveDataHandoff, { host: { type: 'string' }, peer: { type: 'string' } }],
  enroll: [enrollLiveDataHandoff, { host: { type: 'string' } }],
  prepare: [prepareLiveDataHandoff, { to: { type: 'string' } }],
  reclaim: [reclaimLiveDataHandoff, { id: { type: 'string' } }],
  finish: [finishLiveDataHandoff, { to: { type: 'string' }, id: { type: 'string' } }],
  resume: [resumeLiveDataHandoff, { id: { type: 'string' } }],
};

function checkWrite(root, { target }) {
  assertLiveDataWriteAllowed(root, { trackerPath: resolveTrackerPath(root), targets: target });
  return { ok: true };
}

function checkStandalone(root, { 'checkout-only': checkoutOnly }) {
  requireStandaloneDataRoot(root, 'The requested legacy writer');
  if (checkoutOnly && realpathSync(root) !== realpathSync(fileURLToPath(new URL('.', import.meta.url)))) {
    throw new Error('The requested legacy writer requires a standalone checkout with its own data.');
  }
  return { ok: true };
}

function main(args) {
  const [command, ...rest] = args;
  if (!command || ['--help', '-h'].includes(command)) {
    console.log(USAGE);
    return;
  }
  if (!Object.hasOwn(ACTIONS, command)) throw new Error('Unknown handoff command: ' + command + '\n' + USAGE);
  const [action, options] = ACTIONS[command];
  const { values } = parseArgs({ options, args: rest, strict: true, allowPositionals: false });
  console.log(JSON.stringify(action(getCareerOpsRoot(), values)));
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('Live data handoff: ' + error.message);
    process.exitCode = 1;
  }
}
