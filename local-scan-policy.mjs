// Fork policy: verification state is independent of history/application status.
export const LOCAL_GUARD_CODES = new Set(['invalid_url', 'unsupported_protocol', 'blocked_host']);
export function isGuardResult(result) {
  return LOCAL_GUARD_CODES.has(result?.code);
}
export function annotateVerification(offer, result = null, now = new Date()) {
  return { ...offer, verification: {
    state: result?.result === 'active' ? 'active' : 'unconfirmed',
    code: result?.code || 'not_checked',
    reason: result?.reason || 'Posting has not been verified',
    checkedAt: now.toISOString(),
  }};
}
export function verificationNote(offer) {
  const prior = typeof offer.note === 'string' ? offer.note : '';
  if (!offer.verification) return prior;
  const clean = value => String(value ?? '').replace(/[{}\r\n|]/g, ' ').trim();
  const v = offer.verification;
  const marker = 'verification{' + [
    'state=' + clean(v.state), 'code=' + clean(v.code),
    'checked=' + clean(v.checkedAt), 'reason=' + clean(v.reason),
  ].join('; ') + '}';
  return [prior.replace(/verification\{[^}]*\}/g, '').trim(), marker].filter(Boolean).join(' ');
}
export function readVerification(line) {
  const match = String(line).match(/verification\{state=(active|unconfirmed); code=([^;]*); checked=([^;]*); reason=([^}]*)\}/);
  return match ? { state: match[1], code: match[2], checkedAt: match[3], reason: match[4] } : null;
}
