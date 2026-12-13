import createClient, { type Client, type Middleware } from 'openapi-fetch';
import type { components, paths } from '@meatgeekv2/api-specs/types';
import type { TokenGetter } from '../auth/token';
import { newTraceparent } from '../telemetry/traceparent';
import { boundedFetch } from './request-policy';

/**
 * A client typed by libs/api-specs/spec/openapi.yaml. The types are generated
 * by `nx run api-specs:generate-types` before every web build, test, lint and
 * typecheck, so a path, method or body the spec does not declare fails `tsc`.
 */
export type ApiClient = Client<paths>;
export type Device = components['schemas']['Device'];
export type ClaimDeviceRequest = components['schemas']['ClaimDeviceRequest'];
export type Cook = components['schemas']['Cook'];
export type Cut = components['schemas']['Cut'];
export type Milestone = components['schemas']['Milestone'];
export type CutInput = components['schemas']['CutInput'];
export type MilestoneInput = components['schemas']['MilestoneInput'];
export type FoodPort = components['schemas']['FoodPort'];
export type Alarm = components['schemas']['Alarm'];
export type StartCookRequest = components['schemas']['StartCookRequest'];
export type UpdateCookTargetsRequest = components['schemas']['UpdateCookTargetsRequest'];
type CookListResponse = components['schemas']['CookListResponse'];

export interface ApiClientOptions {
  baseUrl: string;
  getToken: TokenGetter;
}

export function createApiClient({ baseUrl, getToken }: ApiClientOptions): ApiClient {
  // #919: a time limit on each attempt, and one retry when safe (./request-policy).
  const client = createClient<paths>({ baseUrl, fetch: boundedFetch() });
  client.use(authAndTraceMiddleware(getToken));
  return client;
}

/**
 * Adds `Authorization: Bearer <token>` and a new W3C `traceparent` to every
 * request, POST /negotiate included. Without RUM each call starts its own
 * trace, which the API continues and returns as `X-Request-ID`. The token
 * comes from the token getter on each call, so an expired token is refreshed
 * silently (or by redirect) rather than reused.
 *
 * When browser RUM is on (src/telemetry/rum.ts), its fetch tracking runs
 * after this and replaces the `traceparent` with its own dependency's: the
 * page view's trace id and a new span id. So the browser dependency and the
 * API request share one trace id, and every call in one page view shares it.
 */
function authAndTraceMiddleware(getToken: TokenGetter): Middleware {
  return {
    async onRequest({ request }) {
      const token = await getToken();
      request.headers.set('Authorization', `Bearer ${token}`);
      request.headers.set('traceparent', newTraceparent());
      return request;
    },
  };
}
