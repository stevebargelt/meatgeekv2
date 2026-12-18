import type { components } from '@meatgeekv2/api-specs/types';
import { problemFromError, problemFromResponse, type ApiProblem } from './problem';

/**
 * The API outcome (#904): what one API call's answer means to the Owner. A
 * caller hands `callApi` a call on the openapi-fetch client and gets back the
 * data, or a Problem that says in MeatGeek's words what went wrong. The error
 * code decides, never the status alone: a status with no code this table
 * knows stays a plain Problem with the server's message and trace id.
 */
export type Outcome<T> =
  | { ok: true; data: T; response: Response }
  | { ok: false; problem: ApiProblem };

/**
 * A refusal the UI can switch on: the API understood the request and said no
 * for a reason the Owner should hear.
 */
export type Refusal =
  | {
      kind:
        | 'notFound'
        | 'cookActive'
        | 'cookNotActive'
        | 'claimRefused'
        | 'deviceConflict'
        | 'deviceTwinFailed'
        | 'validation';
    }
  | { kind: 'cookAlreadyActive'; activeCookId?: string };

type RefusalKind = Refusal['kind'];
type ErrorCode = components['schemas']['ErrorCode'];

/**
 * Which error code is which refusal. Keyed by the contract's ErrorCode, so a
 * code the contract drops fails `tsc` here.
 */
const REFUSALS = {
  NOT_FOUND: 'notFound',
  DEVICE_NOT_FOUND: 'notFound',
  USER_NOT_FOUND: 'notFound',
  RECIPE_NOT_FOUND: 'notFound',
  COOK_ACTIVE: 'cookActive',
  COOK_NOT_ACTIVE: 'cookNotActive',
  COOK_ALREADY_ACTIVE: 'cookAlreadyActive',
  CLAIM_REFUSED: 'claimRefused',
  DEVICE_CONFLICT: 'deviceConflict',
  DEVICE_TWIN_UPDATE_FAILED: 'deviceTwinFailed',
  VALIDATION_ERROR: 'validation',
} as const satisfies Partial<Record<ErrorCode, RefusalKind>>;

/**
 * The action that sent the request, where a refusal's words depend on it: the
 * API has committed different things when it could not tell the Device.
 */
export type DeviceAction = 'startCook' | 'stopCook' | 'claimDevice' | 'releaseDevice';

const TWIN_FAILED: Record<DeviceAction, string> = {
  startCook: 'The cook was saved, but the device was not told about it. Retry to tell the device.',
  stopCook: 'The cook was stopped, but the device was not told. Retry to tell the device.',
  claimDevice: 'MeatGeek could not reach the device to finish claiming it. Retry.',
  releaseDevice: 'MeatGeek could not reach the device, so it is still yours. Retry to release it.',
};

/**
 * MeatGeek's words for a refusal. A refusal not named here (notFound,
 * cookAlreadyActive, validation) keeps the API's message: the caller adds
 * what it knows (a link to the active Cook, the Cut field at fault).
 */
const WORDS: Partial<Record<RefusalKind, string>> = {
  cookActive: 'Stop the active cook on this device before releasing it.',
  cookNotActive: 'This cook has ended, so it can no longer be changed.',
  claimRefused:
    "That code doesn't match this device, or it has expired or been used. " +
    'Run the setup command on the device again to get a fresh code.',
  deviceConflict: 'You already have a device with that name.',
};

/** A call on the openapi-fetch client: its data, or its error body, and the response. */
interface Answer {
  data?: unknown;
  error?: unknown;
  response: Response;
}

/** The data of the operation's 2xx; `undefined` for one with no body (204). */
type SuccessData<A> = A extends { data: infer D; error?: never }
  ? [D] extends [never]
    ? undefined
    : D
  : never;

/**
 * Runs `call` and answers its outcome. Success is the operation's 2xx
 * (`response.ok`). Not `error === undefined`: openapi-fetch leaves `error`
 * undefined for a failure with an empty body (a 204, HEAD or Content-Length 0
 * answer), so only the status tells success. A throw (the network, the token,
 * the page leaving for sign-in) becomes a Problem too.
 */
export async function callApi<A extends Answer>(
  call: () => Promise<A>,
  { action }: { action?: DeviceAction } = {}
): Promise<Outcome<SuccessData<A>>> {
  let answer: A;
  try {
    answer = await call();
  } catch (err) {
    return { ok: false, problem: problemFromError(err) };
  }
  if (succeeded(answer)) return { ok: true, data: answer.data, response: answer.response };
  const { error, response } = answer;
  return { ok: false, problem: classify(problemFromResponse(error, response), error, action) };
}

/** A 2xx: openapi-fetch then holds the operation's success data and no error body. */
function succeeded<A extends Answer>(answer: A): answer is A & { data: SuccessData<A> } {
  return answer.response.ok;
}

function classify(
  problem: ApiProblem,
  body: unknown,
  action: DeviceAction | undefined
): ApiProblem {
  const kind = problem.code === undefined ? undefined : REFUSAL_BY_CODE.get(problem.code);
  if (kind === undefined) return problem;
  const refusal: Refusal =
    kind === 'cookAlreadyActive' ? { kind, activeCookId: activeCookId(body) } : { kind };
  const words = kind === 'deviceTwinFailed' && action ? TWIN_FAILED[action] : WORDS[kind];
  return { ...problem, refusal, ...(words === undefined ? {} : { message: words }) };
}

/** REFUSALS as a Map, so a code such as `toString` is not found on the object's prototype. */
const REFUSAL_BY_CODE = new Map<string, RefusalKind>(Object.entries(REFUSALS));

function activeCookId(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('activeCookId' in body)) return undefined;
  const value = body.activeCookId;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * A list read in one page: every item, or not known to be complete (#904).
 * The page is all there is only when the API says no more follow; with
 * `hasMore` the first page is withheld, so no caller can treat it as the
 * whole list. Nobody pages to the end: with `limit: 100`, the API's largest
 * page, a whole list of Active Cooks fits one page unless the caller has over
 * 100 Devices (a Device has at most one Active Cook). The API may still say
 * `hasMore` on a shorter page (ADR 0019); that reads as incomplete too, the
 * safe answer, since every Device is then offered and the 409 says which is busy.
 */
export type ListRead<T> = { complete: true; items: T[] } | { complete: false };

/**
 * Runs a list call as `callApi` does, and answers its page as a ListRead:
 * `items` picks the page's items out of its data, which must say `hasMore`.
 */
export async function callList<A extends Answer & { data?: { hasMore: boolean } }, T>(
  call: () => Promise<A>,
  items: (page: SuccessData<A>) => T[]
): Promise<Outcome<ListRead<T>>> {
  const outcome = await callApi(call);
  if (!outcome.ok) return outcome;
  // A's constraint makes a list's success data say hasMore.
  const page: unknown = outcome.data;
  const more = typeof page === 'object' && page !== null && 'hasMore' in page && page.hasMore;
  const read: ListRead<T> = more
    ? { complete: false }
    : { complete: true, items: items(outcome.data) };
  return { ok: true, data: read, response: outcome.response };
}
