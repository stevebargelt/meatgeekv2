import * as fs from 'fs';
import * as path from 'path';

import { LIVE_WINDOW_INTERVALS } from '../src';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const SwaggerParser: typeof import('@apidevtools/swagger-parser') = require('@apidevtools/swagger-parser');

const SPEC_PATH = path.resolve(__dirname, '..', 'spec', 'openapi.yaml');

/** `value[key]` when `value` is an object, else `undefined`. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

// #955: the Live window (how many reading intervals old a Device's latest
// Reading may be for the Device to be Live) is written once, in the contract,
// as `components.schemas.LiveWindowIntervals`: an integer schema whose one
// allowed value is the window. The API reads it through `LIVE_WINDOW_INTERVALS`
// (src/index.ts), typed by the generated schema, so a change to the spec's
// value fails to compile until that constant follows it.
describe('the Live window in the contract (#955)', () => {
  let schema: unknown;

  beforeAll(async () => {
    const api: unknown = await SwaggerParser.dereference(SPEC_PATH);
    schema = field(field(field(api, 'components'), 'schemas'), 'LiveWindowIntervals');
  });

  it('is published as components.schemas.LiveWindowIntervals', () => {
    if (schema === undefined) {
      throw new Error(
        'libs/api-specs/spec/openapi.yaml has no components.schemas.LiveWindowIntervals. ' +
          'It is the Live window the API reads (#955); publish it again.'
      );
    }
  });

  it('has one allowed value, a positive integer: the window', () => {
    expect(field(schema, 'type')).toBe('integer');
    const values = field(schema, 'enum');
    expect(Array.isArray(values) ? values.length : values).toBe(1);
    const [value]: unknown[] = Array.isArray(values) ? values : [];
    expect(Number.isInteger(value)).toBe(true);
    expect(typeof value === 'number' && value > 0).toBe(true);
  });

  it('is the value the package exports to the API', () => {
    expect(field(schema, 'enum')).toEqual([LIVE_WINDOW_INTERVALS]);
  });
});

// #957: the iOS live panel reads the window from its bundled spec, where the
// generator makes LiveWindowIntervals a one-case enum, and keeps no copy.
describe('the iOS live panel reads the Live window from the contract (#957)', () => {
  const IOS_MODEL = path.resolve(
    __dirname,
    '..',
    '..',
    '..',
    'apps',
    'ios',
    'MeatGeekKit',
    'Sources',
    'MeatGeekKit',
    'LivePanelModel.swift'
  );
  const source = fs.readFileSync(IOS_MODEL, 'utf8');

  it('takes LivePanelModel.liveWindowIntervals from Components.Schemas.LiveWindowIntervals', () => {
    expect(source).toMatch(
      /static let liveWindowIntervals: Int = \{[^}]*Components\.Schemas\.LiveWindowIntervals\.allCases/
    );
  });

  it('assigns no number to a Live-window constant', () => {
    expect(source).not.toMatch(/(liveAfter|liveWindow)\w*\s*(:\s*\w+\s*)?=\s*\d/i);
  });
});
