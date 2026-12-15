/**
 * #950 — the sanitized 500 every route shares: its log line names a fixed code
 * or a numeric Cosmos status, never the error's text, whatever was thrown.
 */
import { InvocationContext } from '@azure/functions';

import { CosmosConfigError } from '../cosmos/cosmos-adapter';
import { serverError } from './json-http';

function logOf(error: unknown): string[] {
  const errors: string[] = [];
  const context = new InvocationContext({
    invocationId: 'inv-json-http',
    logHandler: (level, ...args) => {
      if (level === 'error') errors.push(args.map(String).join(' '));
    },
  });
  const response = serverError('op', 'Failed', error, 'corr-1', context);
  expect(response.status).toBe(500);
  expect(response.jsonBody).toEqual({
    error: 'INTERNAL_SERVER_ERROR',
    message: 'Failed',
    requestId: 'inv-json-http',
  });
  return errors;
}

describe('serverError (#950)', () => {
  it.each<[string, unknown, string]>([
    ['a thrown string', 'secret detail', 'op failed: cosmos_failure'],
    ['null', null, 'op failed: cosmos_failure'],
    ['an error with a numeric statusCode', { statusCode: 429 }, 'op failed: cosmos_status_429'],
    [
      'a non-numeric statusCode and a numeric code',
      { statusCode: 'Too Many', code: 503 },
      'op failed: cosmos_status_503',
    ],
    ['a string code', { code: 'ENOTFOUND' }, 'op failed: cosmos_failure'],
    [
      'a missing Cosmos setting',
      new CosmosConfigError('COSMOSDB__accountEndpoint'),
      'op failed: cosmos_account_endpoint_not_configured',
    ],
  ])('logs %s as a fixed code, never its text', (_name, error, line) => {
    expect(logOf(error)).toEqual([line]);
  });
});
