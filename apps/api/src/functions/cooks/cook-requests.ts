import { invalidCuts, type CutInput, type MilestoneInput } from './active-cook/active-cook';

/**
 * HAR-75 — validation of the POST /cooks body. Returns the cleaned request or
 * one message naming the field, for a 400 VALIDATION_ERROR.
 *
 * Before HAR-75 the handler checked only that `name`, `deviceId` and `id`
 * were present, stored the rest as sent,
 * and answered 500 to a body that was not valid JSON or was `null`. Now every
 * field has a rule and unknown keys are rejected rather than ignored (as
 * device-requests.ts does), so a body can never carry `userId`, `status` or
 * any other server-owned field towards a document.
 */

export const COOK_NAME_MAX_LENGTH = 100;
export const COOK_MEAT_TYPE_MAX_LENGTH = 100;
export const COOK_NOTES_MAX_LENGTH = 2000;
/** Pounds. Above this is a typo, not a cook. */
export const COOK_WEIGHT_MAX = 1000;
/** Degrees F, inclusive, for every target temperature. */
export const TARGET_TEMP_MIN = 0;
export const TARGET_TEMP_MAX = 1000;

/**
 * MG-84: the cook id is supplied by the client — generated once per start intent
 * and reused on every retry — and must be a UUID. The UUID shape also keeps
 * client ids out of the server's own document ids (`active-device:<deviceId>`).
 */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const START_COOK_KEYS = ['id', 'name', 'deviceId', 'smokerTarget', 'cuts', 'notes'] as const;

export type Validated<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

/** A start request after validation: `name` trimmed, optional fields present
 *  only when sent. */
export interface ValidStartCook {
  readonly id: string;
  readonly name: string;
  readonly deviceId: string;
  readonly smokerTarget?: number;
  readonly cuts?: readonly CutInput[];
  readonly notes?: string;
}

/** #294: the PUT /cooks/{cookId}/targets body after validation. */
export interface ValidCookTargets {
  readonly smokerTarget?: number;
  readonly cuts: readonly CutInput[];
}

function fail<T>(message: string): Validated<T> {
  return { ok: false, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A required text field, trimmed; blank or too long is invalid. */
function text(value: unknown, field: string, maxLength: number): Validated<string> {
  if (typeof value !== 'string') {
    return fail(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return fail(`${field} must be 1-${maxLength} non-blank characters`);
  }
  return { ok: true, value: trimmed };
}

function smokerTarget(value: unknown): Validated<number> {
  if (!isFiniteNumber(value) || value < TARGET_TEMP_MIN || value > TARGET_TEMP_MAX) {
    return fail(`smokerTarget must be a number from ${TARGET_TEMP_MIN} to ${TARGET_TEMP_MAX}`);
  }
  return { ok: true, value };
}

/** Every CutInput and MilestoneInput key. Records, so the compiler fails if the
 *  contract gains or loses a field and these lists are not updated with it. */
const CUT_KEY_SET: Record<keyof CutInput, true> = {
  id: true,
  name: true,
  meatType: true,
  weight: true,
  foodPort: true,
  milestones: true,
};
const MILESTONE_KEY_SET: Record<keyof MilestoneInput, true> = {
  id: true,
  temperature: true,
  action: true,
  smokerTarget: true,
};
const CUT_KEYS: readonly string[] = Object.keys(CUT_KEY_SET);
const MILESTONE_KEYS: readonly string[] = Object.keys(MILESTONE_KEY_SET);

/** `cuts` as sent, checked by ./active-cook/milestone-rule.ts `invalidCuts`, names and kinds trimmed. */
function cuts(value: unknown): Validated<CutInput[]> {
  if (!Array.isArray(value)) {
    return fail('cuts must be a list');
  }
  for (const cut of value) {
    if (!isPlainObject(cut)) return fail('cuts: each Cut must be an object');
    const extra = Object.keys(cut).find(key => !CUT_KEYS.includes(key));
    if (extra !== undefined) return fail(`cuts: ${extra} is not a Cut field`);
    if (!Array.isArray(cut['milestones'])) return fail('cuts: each Cut needs a list of Milestones');
    for (const m of cut['milestones'] as unknown[]) {
      if (!isPlainObject(m)) return fail('cuts: each Milestone must be an object');
      const extraM = Object.keys(m).find(key => !MILESTONE_KEYS.includes(key));
      if (extraM !== undefined) return fail(`cuts: ${extraM} is not a Milestone field`);
    }
  }
  const input = value as CutInput[];
  const invalid = invalidCuts(input);
  if (invalid !== undefined) return fail(`cuts: ${invalid}`);
  for (const cut of input) {
    if (cut.name.trim().length > COOK_NAME_MAX_LENGTH) {
      return fail(`cuts: a Cut name must be at most ${COOK_NAME_MAX_LENGTH} characters`);
    }
    if (cut.meatType.trim().length > COOK_MEAT_TYPE_MAX_LENGTH) {
      return fail(`cuts: a kind of meat must be at most ${COOK_MEAT_TYPE_MAX_LENGTH} characters`);
    }
    if (cut.weight !== undefined && cut.weight > COOK_WEIGHT_MAX) {
      return fail(`cuts: a Cut weight must be at most ${COOK_WEIGHT_MAX}`);
    }
  }
  return {
    ok: true,
    value: input.map(cut => ({ ...cut, name: cut.name.trim(), meatType: cut.meatType.trim() })),
  };
}

/**
 * #240, #294: the PUT /cooks/{cookId}/targets body, `{ cuts, smokerTarget? }`:
 * the cook's whole set of Cuts after the save, and its Smoker Target (left out:
 * cleared). The rules are those of POST /cooks.
 */
export function validateCookTargets(body: unknown): Validated<ValidCookTargets> {
  if (!isPlainObject(body)) {
    return fail('Request body must be a JSON object');
  }
  const extra = Object.keys(body).find(key => key !== 'cuts' && key !== 'smokerTarget');
  if (extra !== undefined) {
    return fail(`${extra} is not a targets field`);
  }
  if (body['cuts'] === undefined) {
    return fail('cuts is required: send [] to remove every Cut');
  }
  const checkedCuts = cuts(body['cuts']);
  if (!checkedCuts.ok) return checkedCuts;
  if (body['smokerTarget'] === undefined) {
    return { ok: true, value: { cuts: checkedCuts.value } };
  }
  const checkedSmoker = smokerTarget(body['smokerTarget']);
  if (!checkedSmoker.ok) return checkedSmoker;
  return { ok: true, value: { cuts: checkedCuts.value, smokerTarget: checkedSmoker.value } };
}

/** POST /cooks body → a start request, or a 400 message naming the field. */
export function validateStartCook(body: unknown): Validated<ValidStartCook> {
  if (!isPlainObject(body)) {
    return fail('Request body must be a JSON object');
  }
  const extra = Object.keys(body).find(
    key => !(START_COOK_KEYS as readonly string[]).includes(key)
  );
  if (extra !== undefined) {
    return fail(`${extra} is not a start-cook field`);
  }

  const name = text(body['name'], 'name', COOK_NAME_MAX_LENGTH);
  if (!name.ok) return name;

  const deviceId = body['deviceId'];
  if (typeof deviceId !== 'string' || deviceId.length === 0) {
    return fail('deviceId must be a non-empty string');
  }

  // MG-84: the client-supplied id is the idempotency key. No server-minted
  // fallback: a request without one could not be retried safely.
  const id = body['id'];
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    return fail('id is required and must be a UUID generated by the client');
  }

  const value: {
    -readonly [K in keyof ValidStartCook]: ValidStartCook[K];
  } = { id, name: name.value, deviceId };

  if (body['smokerTarget'] !== undefined) {
    const checked = smokerTarget(body['smokerTarget']);
    if (!checked.ok) return checked;
    value.smokerTarget = checked.value;
  }

  if (body['cuts'] !== undefined) {
    const checked = cuts(body['cuts']);
    if (!checked.ok) return checked;
    value.cuts = checked.value;
  }

  if (body['notes'] !== undefined) {
    const notes = body['notes'];
    if (typeof notes !== 'string' || notes.length > COOK_NOTES_MAX_LENGTH) {
      return fail(`notes must be a string of at most ${COOK_NOTES_MAX_LENGTH} characters`);
    }
    value.notes = notes;
  }

  return { ok: true, value };
}
