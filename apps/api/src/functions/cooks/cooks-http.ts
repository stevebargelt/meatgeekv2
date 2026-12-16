/**
 * #950 — what the Cook routes share over HTTP: the JSON response shapes every
 * route uses (../../shared/http/json-http.ts) and the Cook error codes. The
 * Cook routes import these from here, never from the Devices routes or from
 * one another.
 */
import type { InvocationContext } from '@azure/functions';

import { errorBody } from '../../shared/http/json-http';

export {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  serverError,
  validationError,
} from '../../shared/http/json-http';

/**
 * The 409 body when the command needs a running Cook and this one is not:
 * error code COOK_NOT_ACTIVE. A function, not a module-level constant, so
 * Stryker's Jest runner can test the code (a load-time literal is a static
 * mutant it cannot kill).
 */
export function cookNotActiveBody(message: string, context: InvocationContext) {
  return errorBody('COOK_NOT_ACTIVE', message, context);
}
