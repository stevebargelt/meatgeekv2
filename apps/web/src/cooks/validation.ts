import type { StartCookRequest } from '../api/client';
import { validateLabel } from '../devices/validation';

/**
 * Client-side checks that mirror the API's StartCookRequest
 * (libs/api-specs/spec/components/schemas/cook.yaml). The server stays
 * authoritative; these only save a round trip.
 */

/** What the start form holds: every field as typed. */
export interface StartCookInput {
  name: string;
  smokerTarget: string;
}

export const EMPTY_START_COOK: StartCookInput = {
  name: '',
  smokerTarget: '',
};

export type StartCookErrors = Partial<Record<keyof StartCookInput, string>>;

/** A blank field is absent; anything else must be a finite number. */
function parseNumber(value: string): number | undefined | 'invalid' {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}

export function validateStartCook(input: StartCookInput): StartCookErrors {
  const errors: StartCookErrors = {
    name: validateLabel('Name', input.name),
  };

  const target = parseNumber(input.smokerTarget);
  if (target === 'invalid' || (target !== undefined && (target < 0 || target > 1000))) {
    errors.smokerTarget = 'Smoker target must be a number from 0 to 1000.';
  }

  return Object.fromEntries(
    Object.entries(errors).filter(([, message]) => message !== undefined)
  ) as StartCookErrors;
}

/**
 * The POST /cooks body for a valid input. `id` is the start intent's
 * idempotency key; a blank smoker target is left out.
 */
export function toStartCookRequest(
  id: string,
  deviceId: string,
  input: StartCookInput
): StartCookRequest {
  const body: StartCookRequest = {
    id,
    deviceId,
    name: input.name.trim(),
  };
  const target = parseNumber(input.smokerTarget);
  if (typeof target === 'number') body.smokerTarget = target;
  return body;
}
