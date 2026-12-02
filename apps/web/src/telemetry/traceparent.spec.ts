import { TRACEPARENT, newTraceparent } from './traceparent';

/** Fills each array it is given with the next queued bytes. */
function queuedBytes(...fills: number[][]) {
  return <T extends ArrayBufferView | null>(array: T): T => {
    const next = fills.shift() ?? [];
    (array as unknown as Uint8Array).set(next);
    return array;
  };
}

describe('newTraceparent', () => {
  it('is a W3C version-00 traceparent with a sampled flag', () => {
    expect(newTraceparent()).toMatch(TRACEPARENT);
    expect(newTraceparent().endsWith('-01')).toBe(true);
  });

  it('starts a new trace on every call', () => {
    const traceIds = new Set(Array.from({ length: 50 }, () => newTraceparent().split('-')[1]));
    expect(traceIds.size).toBe(50);
  });

  it('writes the random bytes as lowercase hex: 16 for the trace id, 8 for the span id', () => {
    const random = queuedBytes(
      Array.from({ length: 16 }, (_, i) => i + 0xa0),
      [0xff, 0, 1, 2, 3, 4, 5, 0x0b]
    );
    expect(newTraceparent(random)).toBe(
      '00-a0a1a2a3a4a5a6a7a8a9aaabacadaeaf-ff0001020304050b-01'
    );
  });

  it('draws again when the trace id or span id comes out all zeros, which W3C forbids', () => {
    const random = queuedBytes(
      new Array(16).fill(0),
      new Array(16).fill(1),
      new Array(8).fill(0),
      new Array(8).fill(2)
    );
    expect(newTraceparent(random)).toBe(`00-${'01'.repeat(16)}-${'02'.repeat(8)}-01`);
  });
});

describe('TRACEPARENT', () => {
  it.each([
    ['00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', true],
    ['00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01', false],
    ['00-00000000000000000000000000000000-b7ad6b7169203331-01', false],
    ['00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01', false],
    ['ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', false],
    ['00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331', false],
  ])('%s valid: %s', (value, valid) => {
    expect(TRACEPARENT.test(value)).toBe(valid);
  });
});
