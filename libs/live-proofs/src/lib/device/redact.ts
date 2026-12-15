/**
 * HAR-138, moved here by #952: the one Claim Code redaction every TypeScript
 * live proof uses.
 *
 * A Claim Code as simdevice prints it is `XXXX-XXXX-XXXX` in Crockford base32
 * (no I, L, O or U), not inside a longer dashed or alphanumeric run (so the
 * middle of a UUID is not one). The boundaries are lookarounds, which consume
 * nothing, so two codes one character apart are both found (#804: the bash
 * copy's `sed` ate the character between them and missed the second).
 */
const CLAIM_CODE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(?![0-9A-Za-z-])/g;

/** `text` with everything shaped like a Claim Code replaced by `[redacted]`. */
export function maskClaimCodes(text: string): string {
  return text.replace(CLAIM_CODE, '[redacted]');
}
