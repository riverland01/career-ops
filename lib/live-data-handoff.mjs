/**
 * Write admission for an opt-in, eventually synced data folder. Version 1 uses
 * local handoff grants. Version 2 accepts writes from any correctly pinned
 * checkout. Operation-specific locks still protect local read-modify-write
 * sequences. Drive sync does not provide cross-host serialization.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCareerOpsWorkspacePin, resolveTrackerPathForWrite } from '../path-resolver.mjs';

export const LIVE_DATA_MARKER = '.career-ops-live.json';
export const LIVE_DATA_RECEIPT = '.career-ops-live-handoff.json';

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HOST = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validHost = (name) => typeof name === 'string' && HOST.test(name);
const heldWriterLeases = new Set();
const checkoutRoot = fileURLToPath(new URL('..', import.meta.url));

function statIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readJson(path) {
  const status = statIfPresent(path);
  if (!status) return null;
  if (!status.isFile() || status.isSymbolicLink()) throw new Error('Expected a plain JSON file at ' + path);
  const text = readFileSync(path, 'utf8');
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error('Invalid JSON at ' + path, { cause: error });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object at ' + path);
  return value;
}

function writeJson(path, value) {
  const temp = path + '.tmp-' + randomUUID();
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } finally {
    if (statIfPresent(temp)) unlinkSync(temp);
  }
}

function inside(parent, path) {
  const rel = relative(parent, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function canonicalDestination(path) {
  const absolute = resolve(path);
  let ancestor = absolute;
  while (!statIfPresent(ancestor)) {
    const parent = resolve(ancestor, '..');
    if (parent === ancestor) throw new Error('Path is unavailable: ' + absolute);
    ancestor = parent;
  }
  return resolve(realpathSync(ancestor), relative(ancestor, absolute));
}

function syncBoundary(root) {
  const configured = process.env.CAREER_OPS_LIVE_SYNC_ROOT?.trim();
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('Use an absolute CAREER_OPS_LIVE_SYNC_ROOT');
    const boundary = resolve(configured);
    if (!inside(canonicalDestination(boundary), canonicalDestination(root))) {
      throw new Error('CAREER_OPS_LIVE_SYNC_ROOT must contain the live data root');
    }
    return boundary;
  }
  let ancestor = root;
  while (dirname(ancestor) !== ancestor) {
    if (basename(ancestor).toLowerCase() === 'my drive') return ancestor;
    ancestor = dirname(ancestor);
  }
  return root;
}

function requireExpectedWorkspace(marker, expected = getCareerOpsWorkspacePin()) {
  if (expected !== null && (!ID.test(expected) || marker?.workspaceId !== expected)) {
    throw new Error('The resolved data root is not the expected live workspace');
  }
}

function isSyncedDestination(root, path) {
  const boundary = syncBoundary(root);
  return inside(boundary, resolve(path)) ||
    inside(canonicalDestination(boundary), canonicalDestination(path));
}

function readWorkspace(dataRoot) {
  const marker = readJson(join(dataRoot, LIVE_DATA_MARKER));
  if (marker && (typeof marker.workspaceId !== 'string' || !ID.test(marker.workspaceId) || (
    marker.version !== 2 && (
      marker.version !== 1 || !validHost(marker.initialHost) ||
      !validHost(marker.peerHost) || marker.initialHost === marker.peerHost
    )
  ))) throw new Error('Invalid live-data workspace marker');
  return marker;
}

export function isLiveDataRoot(dataRoot) {
  return Boolean(readWorkspace(resolve(dataRoot)));
}

export function requireStandaloneDataRoot(dataRoot, command) {
  if (isLiveDataRoot(dataRoot)) {
    throw new Error(command + ' requires a standalone workspace. Run the corresponding career-ops mode from a pinned checkout for live data.');
  }
}

function localContext(dataRoot, options) {
  const root = resolve(dataRoot);
  const directory = resolve(options.stateDir || process.env.CAREER_OPS_LIVE_STATE_DIR ||
    join(homedir(), '.career-ops', 'live-data'));
  const rootKey = process.platform === 'win32' ? root.toLowerCase() : root;
  const statePath = join(directory, digest(rootKey) + '.json');
  return { root, directory, statePath, lockPath: statePath + '.lock', writersPath: statePath + '.writers' };
}

function requireLocalDirectory(context) {
  // Check both the named path and existing symlink ancestors before mkdir.
  if (isSyncedDestination(context.root, context.directory)) {
    throw new Error('Keep CAREER_OPS_LIVE_STATE_DIR outside the synced folder');
  }
}

export function isLiveDataSharedPath(dataRoot, path) {
  const root = resolve(dataRoot);
  return Boolean(readWorkspace(root)) && isSyncedDestination(root, path);
}

/**
 * Resolve a host-local derived file for a live workspace. Return undefined
 * for ordinary roots so callers can preserve their current defaults.
 */
export function liveDataLocalFilePath(dataRoot, name, override) {
  const context = localContext(dataRoot, {});
  const marker = readWorkspace(context.root);
  requireExpectedWorkspace(marker);
  if (marker?.version !== 2) readState(context, marker);
  if (!marker) return undefined;
  if (basename(name) !== name) throw new Error('Expected a plain host-local filename');
  requireLocalDirectory(context);
  const path = override || join(context.directory, marker.workspaceId + '-' + name);
  if (isSyncedDestination(context.root, path)) {
    throw new Error('Keep host-local files outside the synced folder: ' + path);
  }
  return canonicalDestination(path);
}

function withLocalTransition(context, action) {
  requireLocalDirectory(context);
  mkdirSync(context.directory, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(context.lockPath, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('A local handoff command is still running. Inspect the local transition lock before retrying.');
  }
  try {
    return action();
  } finally {
    rmdirSync(context.lockPath);
  }
}

function readState(context, marker) {
  const state = readJson(context.statePath);
  if (!state) return null;
  if (!marker || state.workspaceId !== marker.workspaceId) {
    throw new Error('Local handoff state does not match the workspace. Check the mount and marker.');
  }
  if (
    ![marker.initialHost, marker.peerHost].includes(state.host) ||
    !Number.isSafeInteger(state.sequence) || state.sequence < 0 ||
    (state.sequence === 0 ? state.transferId !== null : !ID.test(state.transferId)) ||
    typeof state.active !== 'boolean'
  ) throw new Error('Invalid local handoff state');
  if (state.pending) {
    validateReceipt(state.pending, marker);
    if (state.active || state.pending.from !== state.host ||
        state.pending.id !== state.transferId || state.pending.sequence !== state.sequence) {
      throw new Error('Invalid local handoff release');
    }
  }
  if (state.prepared && (state.active || state.pending || !ID.test(state.prepared.id) ||
      state.prepared.to !== peerHost(marker, state.host))) {
    throw new Error('Invalid prepared live-data handoff');
  }
  return state;
}

function validateReceipt(receipt, marker) {
  if (
    receipt.version !== 1 || receipt.workspaceId !== marker.workspaceId ||
    !ID.test(receipt.id) || !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 ||
    (receipt.sequence === 1 ? receipt.previousId !== null : !ID.test(receipt.previousId)) ||
    ![marker.initialHost, marker.peerHost].includes(receipt.from) ||
    ![marker.initialHost, marker.peerHost].includes(receipt.to) || receipt.from === receipt.to ||
    !SHA256.test(receipt.digest) || !Array.isArray(receipt.files) ||
    !receipt.files.every((file) => Array.isArray(file) && file.length === 3 &&
      typeof file[0] === 'string' && !/[\x00-\x1f]/.test(file[0]) &&
      Number.isSafeInteger(file[1]) && file[1] >= 0 && SHA256.test(file[2])) ||
    digest(JSON.stringify(receipt.files)) !== receipt.digest
  ) throw new Error('Invalid live-data transfer receipt');
}

function readReceipt(root, marker) {
  const receipt = readJson(join(root, LIVE_DATA_RECEIPT));
  if (receipt) validateReceipt(receipt, marker);
  return receipt;
}

function sharedStateMatches(state, receipt) {
  return state.transferId === (receipt?.id ?? null) &&
    state.sequence === (receipt?.sequence ?? 0) &&
    (!receipt || receipt.to === state.host);
}

function requireCanonicalTracker(root, trackerPath) {
  const tracker = join(root, 'data', 'applications.md');
  if (!statIfPresent(tracker)?.isFile() || relative(tracker, canonicalDestination(tracker)) !== '') {
    throw new Error('The live data root is missing plain data/applications.md');
  }
  if (trackerPath && relative(tracker, canonicalDestination(trackerPath)) !== '') {
    throw new Error('The live tracker must be data/applications.md inside the live data root');
  }
}

export function assertLiveDataTrackerPath(dataRoot, trackerPath) {
  const context = localContext(dataRoot, {});
  const marker = readWorkspace(context.root);
  requireExpectedWorkspace(marker);
  if (marker?.version !== 2) readState(context, marker);
  if (marker) requireCanonicalTracker(realpathSync(context.root), trackerPath);
}

/**
 * Call with the resolved DATA_ROOT before an opted-in writer changes data.
 * An unmarked root with no local enrollment retains ordinary repo behavior.
 * CAREER_OPS_LIVE_WORKSPACE may pin the expected UUID to catch a misrouted root.
 */
export function assertLiveDataWriteAllowed(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  const marker = readWorkspace(context.root);
  requireExpectedWorkspace(marker, options.workspaceId);
  if (marker?.version === 2) {
    requireDirectWriter(context, marker, options);
    return;
  }
  const state = readState(context, marker);
  if (!marker) return;
  requireLocalDirectory(context);
  if (statIfPresent(context.lockPath)) {
    throw new Error('Live data is read-only here. Resume the exact incoming handoff first.');
  }
  requireActiveWriter(context, marker, state, options);
}

function requireActiveWriter(context, marker, state, options) {
  if (state?.prepared) {
    throw new Error('Live data is read-only here. Reclaim or finalize the prepared handoff first.');
  }
  if (!state?.active) {
    throw new Error('Live data is read-only here. Resume the exact incoming handoff first.');
  }
  if (!sharedStateMatches(state, readReceipt(context.root, marker))) {
    throw new Error('The synced handoff receipt changed. Keep this computer read-only until reconciled.');
  }
  requireWriteDestinations(context, options);
}

function requireDirectWriter(context, marker, options) {
  const pin = options.workspaceId ?? getCareerOpsWorkspacePin();
  if (pin === null) {
    throw new Error('Pin the live workspace ID in .career-ops-workspace before writing');
  }
  requireExpectedWorkspace(marker, pin);
  requireLocalDirectory(context);
  requireSeparateCheckout(context.root);
  requireWriteDestinations(context, {
    ...options,
    trackerPath: options.trackerPath ?? resolveTrackerPathForWrite(context.root),
  });
}

function requireSeparateCheckout(root) {
  if (isSyncedDestination(root, checkoutRoot) ||
      inside(canonicalDestination(checkoutRoot), canonicalDestination(root))) {
    throw new Error('Keep the career-ops checkout separate from the live data folder');
  }
}

function requireWriteDestinations(context, options) {
  const root = realpathSync(context.root);
  requireCanonicalTracker(root, options.trackerPath);
  for (const target of options.targets ?? []) {
    if (!inside(root, canonicalDestination(target))) throw new Error('Write target is outside the live data root: ' + target);
  }
}

function writerLeaseDirectoryExists(context) {
  const status = statIfPresent(context.writersPath);
  if (!status) return false;
  if (!status.isDirectory() || status.isSymbolicLink() ||
      !inside(realpathSync(context.directory), realpathSync(context.writersPath)) ||
      isSyncedDestination(context.root, context.writersPath)) {
    throw new Error('Inspect the unexpected local live-data writer lease directory.');
  }
  return true;
}

function leaseJson(path) {
  try {
    return readJson(path);
  } catch (error) {
    // A living writer may release its lease while a handoff is inspecting it.
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function processMayBeRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function requireNoWriterLeases(context, marker, state) {
  if (!writerLeaseDirectoryExists(context)) return;
  let active = 0;
  for (const name of readdirSync(context.writersPath)) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (!ID.test(id)) throw new Error('Inspect unexpected local live-data writer lease metadata.');
    const path = join(context.writersPath, name);
    const lease = leaseJson(path);
    if (!lease) continue;
    if (lease.version !== 1 || lease.id !== id || lease.workspaceId !== marker.workspaceId ||
        lease.host !== state.host || !Number.isSafeInteger(lease.pid) || lease.pid <= 0) {
      throw new Error('Inspect invalid local live-data writer lease metadata.');
    }
    if (processMayBeRunning(lease.pid)) active++;
    else {
      // Only reap a validated local record whose PID is definitively absent.
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  if (active) throw new Error(`Cannot finish while ${active} live-data write lease(s) are active. Wait for local writes to finish and retry.`);
}

function releaseWriterLeasesOnExit() {
  for (const release of heldWriterLeases) {
    try { release(); } catch { /* a later handoff will inspect any surviving lease */ }
  }
}

/** Admit one guarded operation and return a release function to call after its last write. */
export function acquireLiveDataWriteLease(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  const initialMarker = readWorkspace(context.root);
  requireExpectedWorkspace(initialMarker, options.workspaceId);
  if (!initialMarker) {
    readState(context, initialMarker);
    return () => {};
  }
  if (initialMarker.version === 2) {
    requireDirectWriter(context, initialMarker, options);
    return () => {};
  }

  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, initialMarker.workspaceId);
    if (marker.version !== 1) throw new Error('Live workspace mode changed during admission. Retry the operation.');
    const state = readState(context, marker);
    requireActiveWriter(context, marker, state, options);
    if (!writerLeaseDirectoryExists(context)) mkdirSync(context.writersPath, { mode: 0o700 });

    const id = randomUUID();
    const path = join(context.writersPath, id + '.json');
    writeJson(path, { version: 1, id, workspaceId: marker.workspaceId, host: state.host, pid: process.pid });
    function release() {
      if (!heldWriterLeases.has(release)) return;
      if (!writerLeaseDirectoryExists(context)) throw new Error('The local live-data writer lease directory disappeared.');
      const lease = leaseJson(path);
      if (lease) {
        if (lease.id !== id || lease.workspaceId !== marker.workspaceId || lease.pid !== process.pid) {
          throw new Error('The local live-data writer lease changed during the operation.');
        }
        unlinkSync(path);
      }
      heldWriterLeases.delete(release);
      if (!heldWriterLeases.size) process.removeListener('exit', releaseWriterLeasesOnExit);
    }
    if (!heldWriterLeases.size) process.on('exit', releaseWriterLeasesOnExit);
    heldWriterLeases.add(release);
    return release;
  });
}

function housekeeping(name) {
  const lower = name.toLowerCase();
  return lower === '.ds_store' || lower === 'thumbs.db' || lower.startsWith('._');
}

function validateManagedEntry(path, name) {
  const lower = name.toLowerCase();
  if (
    /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) throw new Error('Non-portable live data path: ' + path);
  if (/\.pending-scan\.json$|^\d+-reserved\.md$|\.lock(?:$|\.)|\.tmp-\w+/i.test(name) ||
      /^\.career-ops-render-[a-f0-9-]{36}\.html$|^\..+\.\d+\.\d+\.[a-f0-9-]{36}\.tmp$/i.test(name)) {
    throw new Error('Finish or recover pending work on the current writer first: ' + path);
  }
  if (lower.startsWith('.career-ops-live')) {
    throw new Error('Inspect unexpected live handoff metadata before continuing: ' + path);
  }
  if (
    /^(?:\.git|\.mcp\.json|node_modules|lo-profile|\.playwright-mcp|debug\.log)$/.test(lower) ||
    lower.startsWith('.env') ||
    /^integration-(?:audit-|v\d)/.test(lower) || /\.(?:db|sqlite3?)(?:-wal|-shm)?$/.test(lower) ||
    /^batch\/(?:logs|scrape-audit)(?:\/|$)/i.test(path) || /^data\/connections\.csv$/i.test(path)
  ) throw new Error('Keep this machine-local artifact outside the live data folder: ' + path);
}

function snapshot(root) {
  const files = [];
  const seen = new Set();
  const canonicalRoot = realpathSync(root);
  function visit(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const { name } = entry;
      if (housekeeping(name) || (!prefix && [LIVE_DATA_MARKER, LIVE_DATA_RECEIPT].includes(name))) continue;
      const path = prefix + name.normalize('NFC');
      validateManagedEntry(path, name);
      const lower = path.toLowerCase();
      if (seen.has(lower)) throw new Error('Conflicting case or Unicode spellings: ' + path);
      seen.add(lower);
      const local = join(directory, name);
      if (entry.isSymbolicLink() || lstatSync(local).isSymbolicLink()) {
        throw new Error('The live data folder requires plain files and directories: ' + path);
      }
      if (!inside(canonicalRoot, realpathSync(local))) {
        throw new Error('A live data path resolves outside the workspace: ' + path);
      }
      if (entry.isDirectory()) visit(local, path + '/');
      else if (entry.isFile()) {
        const bytes = readFileSync(local);
        files.push([path, bytes.length, digest(bytes)]);
      } else {
        throw new Error('The live data folder requires plain files and directories: ' + path);
      }
    }
  }
  visit(root);
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!files.some(([path]) => path === 'data/applications.md')) {
    throw new Error('The live data root is missing data/applications.md');
  }
  return { files, digest: digest(JSON.stringify(files)) };
}

function initialState(marker, host, active) {
  return { workspaceId: marker.workspaceId, host, active, sequence: 0, transferId: null };
}

function peerHost(marker, host) {
  return host === marker.initialHost ? marker.peerHost : marker.initialHost;
}

export function initializeLiveDataHandoff(dataRoot, options = {}) {
  const { host, peer } = options;
  if (!validHost(host) || !validHost(peer) || host === peer) {
    throw new Error('Pass distinct lowercase names with --host and --peer');
  }
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    if (readWorkspace(context.root) || statIfPresent(context.statePath) ||
        statIfPresent(join(context.root, LIVE_DATA_RECEIPT))) {
      throw new Error('This root already has handoff metadata. Inspect status before making changes.');
    }
    snapshot(context.root);
    const marker = { version: 1, workspaceId: randomUUID(), initialHost: host, peerHost: peer };
    writeJson(context.statePath, initialState(marker, host, true));
    writeJson(join(context.root, LIVE_DATA_MARKER), marker);
    return { workspaceId: marker.workspaceId, host, mode: 'write' };
  });
}

export function enrollLiveDataHandoff(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireLegacyMode(marker);
    if (!marker || options.host !== marker.peerHost) {
      throw new Error('Enrollment is for the configured peer on its own computer');
    }
    const state = readState(context, marker);
    if (state) throw new Error('Already enrolled. Inspect status without resetting the local grant.');
    const receipt = readReceipt(context.root, marker);
    if (receipt && receipt.sequence > 1) {
      throw new Error('This workspace is already in use. Recover the existing local grant manually.');
    }
    writeJson(context.statePath, initialState(marker, options.host, false));
    return { workspaceId: marker.workspaceId, host: options.host, mode: 'read-only' };
  });
}

export function liveDataStatus(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  const marker = readWorkspace(context.root);
  requireExpectedWorkspace(marker, options.workspaceId);
  if (marker?.version === 2) {
    const result = { workspaceId: marker.workspaceId, admission: 'direct', mode: 'read-only' };
    try {
      requireDirectWriter(context, marker, options);
      result.mode = 'write';
    } catch (error) {
      result.reason = error.message;
    }
    return result;
  }
  const state = readState(context, marker);
  if (!marker) return { mode: 'unconfigured' };
  const receipt = readReceipt(context.root, marker);
  const writable = state?.active && !statIfPresent(context.lockPath) && sharedStateMatches(state, receipt);
  return {
    workspaceId: marker.workspaceId,
    host: state?.host ?? null,
    mode: writable ? 'write' : 'read-only',
    pendingPublication: Boolean(state?.pending),
    handoff: receipt && { id: receipt.id, from: receipt.from, to: receipt.to, sequence: receipt.sequence },
    ...(state?.prepared && { prepared: state.prepared }),
    ...(state?.pending && { finalizing: { id: state.pending.id, to: state.pending.to } }),
  };
}

function requireLegacyMode(marker) {
  if (marker?.version === 2) throw new Error('This workspace uses direct writes. Use status or check.');
}

/** Publish the version change only after both installations have passed the pilot. */
export function activateDirectLiveData(dataRoot, options = {}) {
  if (!options.confirm || !ID.test(options.workspace)) {
    throw new Error('Use activate-direct --workspace <exact-workspace-id> --confirm');
  }
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, options.workspaceId);
    requireExpectedWorkspace(marker, options.workspace);
    requireSeparateCheckout(context.root);
    if (marker.version === 2) return { workspaceId: marker.workspaceId, admission: 'direct' };
    const state = readState(context, marker);
    requireActiveWriter(context, marker, state, {
      trackerPath: resolveTrackerPathForWrite(context.root),
    });
    requireNoWriterLeases(context, marker, state);
    snapshot(context.root);
    writeJson(join(context.root, LIVE_DATA_MARKER), { version: 2, workspaceId: marker.workspaceId });
    return { workspaceId: marker.workspaceId, admission: 'direct' };
  });
}

/** Pause local writes without issuing a receipt the peer could accept. */
export function prepareLiveDataHandoff(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, options.workspaceId);
    requireLegacyMode(marker);
    const state = readState(context, marker);
    const shared = readReceipt(context.root, marker);
    if (!state?.active || !sharedStateMatches(state, shared)) {
      throw new Error('Only the current writer can prepare a handoff. Inspect status for an existing handoff.');
    }
    const to = peerHost(marker, state.host);
    if (options.to !== to) throw new Error('Pass the other computer explicitly with --to ' + to);
    requireNoWriterLeases(context, marker, state);

    const prepared = { id: randomUUID(), to };
    writeJson(context.statePath, { ...state, active: false, prepared });
    return { ...prepared, mode: 'read-only' };
  });
}

export function reclaimLiveDataHandoff(dataRoot, options = {}) {
  if (!ID.test(options.id)) throw new Error('Use --id with the exact prepared handoff UUID');
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, options.workspaceId);
    requireLegacyMode(marker);
    const state = readState(context, marker);
    if (state?.prepared?.id !== options.id) {
      throw new Error('Only an unpublished handoff prepared on this computer can be reclaimed. Inspect status.');
    }
    if (!sharedStateMatches(state, readReceipt(context.root, marker))) {
      throw new Error('The synced handoff receipt changed. Keep this computer read-only until reconciled.');
    }
    requireCanonicalTracker(realpathSync(context.root));

    const reclaimed = { ...state, active: true };
    delete reclaimed.prepared;
    writeJson(context.statePath, reclaimed);
    return { id: options.id, host: state.host, mode: 'write' };
  });
}

/**
 * Revoke the local grant before publication. If publication fails, only an
 * explicit retry by the outgoing host can publish the same frozen transfer.
 */
export function finishLiveDataHandoff(dataRoot, options = {}) {
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, options.workspaceId);
    requireLegacyMode(marker);
    const state = readState(context, marker);
    if (!state) throw new Error('Enroll this computer before trying a handoff');
    const recipient = peerHost(marker, state.host);
    if (options.to !== recipient) throw new Error('Pass the other computer explicitly with --to ' + recipient);

    const shared = readReceipt(context.root, marker);
    const saved = state.pending;
    if ((state.prepared || options.id !== undefined) &&
        (!ID.test(options.id) || (state.prepared ?? saved)?.id !== options.id)) {
      throw new Error('Use --id with the exact prepared handoff UUID to finalize it.');
    }
    if (!saved && (!(state.active || state.prepared) || !sharedStateMatches(state, shared))) {
      throw new Error('Only the current writer can finish a handoff');
    }
    requireNoWriterLeases(context, marker, state);
    if (saved) {
      // The only successful retry publishes the same frozen payload; it
      // never edits the data or regenerates a transfer after a failure.
      const alreadyPublished = shared?.id === saved.id && shared.digest === saved.digest;
      const safeToPublish = !alreadyPublished && (shared?.id ?? null) === saved.previousId &&
        saved.digest === snapshot(context.root).digest;
      if (!alreadyPublished && !safeToPublish) {
        throw new Error('Data or receipt changed after release. Keep both computers read-only and reconcile.');
      }
    }

    const handoff = saved || {
      version: 1, workspaceId: marker.workspaceId, id: state.prepared?.id ?? randomUUID(),
      previousId: state.transferId, sequence: state.sequence + 1,
      from: state.host, to: recipient, ...snapshot(context.root),
    };
    const released = { ...state, active: false, sequence: handoff.sequence, transferId: handoff.id };
    delete released.prepared;
    writeJson(context.statePath, { ...released, pending: handoff });
    if (shared?.id !== handoff.id) writeJson(join(context.root, LIVE_DATA_RECEIPT), handoff);
    delete released.pending;
    writeJson(context.statePath, released);
    return { id: handoff.id, to: handoff.to, sequence: handoff.sequence, mode: 'read-only' };
  });
}

export function resumeLiveDataHandoff(dataRoot, options = {}) {
  if (!ID.test(options.id)) throw new Error('Use --id with the exact handoff UUID from the outgoing computer');
  const context = localContext(dataRoot, options);
  return withLocalTransition(context, () => {
    const marker = readWorkspace(context.root);
    requireExpectedWorkspace(marker, options.workspaceId);
    requireLegacyMode(marker);
    const state = readState(context, marker);
    if (!state) throw new Error('Enroll this computer before trying a handoff');
    if (state.active || state.pending) throw new Error('This computer is already active or has an unfinished release');
    const receipt = readReceipt(context.root, marker);
    if (!receipt || receipt.id !== options.id || receipt.to !== state.host ||
        receipt.sequence !== state.sequence + 1 || receipt.previousId !== state.transferId) {
      throw new Error('The requested handoff is stale, missing, or addressed to another computer');
    }
    const { files, digest: localDigest } = snapshot(context.root);
    if (localDigest !== receipt.digest) {
      const expected = new Map(receipt.files.map(([path, size, hash]) => [path, size + '/' + hash]));
      const actual = new Map(files.map(([path, size, hash]) => [path, size + '/' + hash]));
      const different = [...new Set([...expected.keys(), ...actual.keys()])].filter((path) => expected.get(path) !== actual.get(path));
      throw new Error('Synced data is incomplete or changed: ' + different.slice(0, 8).join(', '));
    }
    const latest = readReceipt(context.root, marker);
    if (latest?.id !== receipt.id || latest.digest !== receipt.digest) {
      throw new Error('The synced handoff receipt changed during verification. Check Drive sync and retry.');
    }
    writeJson(context.statePath, { ...state, active: true, sequence: receipt.sequence, transferId: receipt.id });
    return { id: receipt.id, host: state.host, sequence: receipt.sequence, mode: 'write' };
  });
}
