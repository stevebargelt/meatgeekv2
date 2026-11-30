import type { components } from '@meatgeekv2/api-specs/types';
import { createApiClient, type StartCookRequest } from '../api/client';
import { installFetch, jsonResponse } from '../test/fakes';
import { formatElapsed } from './time';
import { EMPTY_START_COOK, toStartCookRequest, validateStartCook } from './validation';

const ID = '0b6f1d2e-6a51-4c3e-9f6e-8a1d2c3b4a5f';

describe('validateStartCook', () => {
  it('accepts a minimal valid input', () => {
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'Ribs' })).toEqual({});
  });

  it('applies the StartCookRequest rules', () => {
    expect(validateStartCook({ name: ' ', smokerTarget: '-1' })).toEqual({
      name: 'Name is required.',
      smokerTarget: 'Smoker target must be a number from 0 to 1000.',
    });
    expect(validateStartCook({ name: 'a', smokerTarget: 'hot' })).toEqual({
      smokerTarget: 'Smoker target must be a number from 0 to 1000.',
    });
    expect(validateStartCook({ name: 'a', smokerTarget: '1000.5' })).toEqual({
      smokerTarget: 'Smoker target must be a number from 0 to 1000.',
    });
    expect(validateStartCook({ name: 'a', smokerTarget: '1000' })).toEqual({});
    expect(validateStartCook({ name: 'a', smokerTarget: '0' })).toEqual({});
  });
});

describe('toStartCookRequest', () => {
  it('trims text, parses numbers and leaves blank fields out', () => {
    expect(toStartCookRequest(ID, 'meatgeek3', { name: ' Ribs ', smokerTarget: ' 250 ' })).toEqual(
      { id: ID, deviceId: 'meatgeek3', name: 'Ribs', smokerTarget: 250 }
    );
    expect(toStartCookRequest(ID, 'meatgeek3', { name: 'Ribs', smokerTarget: '' })).toEqual({
      id: ID,
      deviceId: 'meatgeek3',
      name: 'Ribs',
    });
  });
});

describe('formatElapsed', () => {
  it('prints H:MM:SS and never goes negative', () => {
    expect(formatElapsed(0)).toBe('0:00:00');
    expect(formatElapsed(3_723_999)).toBe('1:02:03');
    expect(formatElapsed(30 * 3600 * 1000)).toBe('30:00:00');
    expect(formatElapsed(-5000)).toBe('0:00:00');
  });
});

describe('the start body is typed from the spec', () => {
  it("is the spec's StartCookRequest: missing, unknown and mistyped fields fail tsc", async () => {
    const { fetchMock } = installFetch(() => jsonResponse(201, {}));
    const client = createApiClient({ baseUrl: 'https://x.test/api', getToken: async () => 't' });
    const body = toStartCookRequest(ID, 'meatgeek3', {
      ...EMPTY_START_COOK,
      name: 'a',
    });

    // These lines exist for `tsc` (nx run web:typecheck, and ts-jest here):
    // if the generated types ever accepted them, the @ts-expect-error
    // directives would themselves become errors.
    const fromSpec: components['schemas']['StartCookRequest'] = body;
    const alias: StartCookRequest = fromSpec;
    // @ts-expect-error StartCookRequest requires name
    await client.POST('/cooks', { body: { id: ID, deviceId: 'meatgeek3' } });
    // @ts-expect-error smokerTarget is a number, not the form's string
    await client.POST('/cooks', { body: { ...alias, smokerTarget: '225' } });
    // @ts-expect-error StartCookRequest has no `probeTarget` field
    const unknownField: StartCookRequest = { ...alias, probeTarget: 200 };
    // @ts-expect-error StartCookRequest no longer has per-probe `targetTemps`
    const unknownProbe: StartCookRequest = { ...alias, targetTemps: { probe1: 200 } };

    await client.POST('/cooks', { body });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect([unknownField, unknownProbe]).toHaveLength(2);
  });
});
