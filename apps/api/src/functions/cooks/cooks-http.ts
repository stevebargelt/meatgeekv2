/**
 * #950 — what the Cook routes share over HTTP: the JSON response shapes every
 * route uses (../../shared/http/json-http.ts) and the Cook error codes. The
 * Cook routes import these from here, never from the Devices routes or from
 * one another.
 */
export {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  serverError,
  validationError,
} from '../../shared/http/json-http';

/** 409: the command needs a running Cook and this one is not. */
export const COOK_NOT_ACTIVE = 'COOK_NOT_ACTIVE';
