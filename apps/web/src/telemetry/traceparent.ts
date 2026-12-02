/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/): a `traceparent`
 * the browser sends on an API call, so the call starts a trace the API
 * continues. The browser is the root, so it makes the sampling decision; in
 * dev every trace is sampled (flag 01), and the API honours that flag.
 * With browser RUM on, the SDK replaces this header with one under the page
 * view's trace (see src/api/client.ts).
 */

/** A version-00 traceparent: lowercase hex, neither id all zeros. */
export const TRACEPARENT = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

type RandomFill = <T extends ArrayBufferView | null>(array: T) => T;

const SAMPLED = '01';

/** A new trace: a random trace id and span id, sampled. */
export function newTraceparent(
  random: RandomFill = array => crypto.getRandomValues(array)
): string {
  return `00-${randomHexId(16, random)}-${randomHexId(8, random)}-${SAMPLED}`;
}

/** `bytes` random bytes as hex, drawn again if all zeros (an invalid id). */
function randomHexId(bytes: number, random: RandomFill): string {
  for (;;) {
    const array = random(new Uint8Array(bytes));
    if (array.some(byte => byte !== 0)) {
      return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
    }
  }
}
