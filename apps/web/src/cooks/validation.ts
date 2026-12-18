import type {
  Cook,
  Cut,
  CutInput,
  FoodPort,
  MilestoneInput,
  StartCookRequest,
  UpdateCookTargetsRequest,
} from '../api/client';
import { validateLabel } from '../devices/validation';
import {
  spreadToFahrenheit,
  toDisplaySpread,
  toDisplayUnit,
  toFahrenheit,
  unitSymbol,
  type TemperatureUnit,
} from '../live/format';

/**
 * Client-side checks that mirror the API's StartCookRequest
 * (libs/api-specs/spec/components/schemas/cook.yaml) and its Cut rules
 * (apps/api/src/functions/cooks/: milestone-rule.ts `invalidCuts`, the length
 * and weight limits of cook-requests.ts `cuts`, and smoker-rule.ts
 * `invalidSmokerTarget` for a Milestone's Smoker Target). The server stays
 * authoritative; these only save a round trip.
 */

/** The Food Ports a Cut can be on (the spec's FoodPort). */
export const FOOD_PORTS: readonly FoodPort[] = [1, 2, 3, 4];

/** The upper bound of the Smoker Target and of a Cut's weight, °F and lb (the API's). */
const SMOKER_TARGET_MAX = 1000;
const WEIGHT_MAX = 1000;
/** The upper bound of the Smoker Range, ± °F (the API's smoker-rule.ts). */
const SMOKER_RANGE_MAX = 200;

/** A Milestone as typed. `key` is also the id sent: unique and stable while editing. */
export interface MilestoneDraft {
  key: string;
  temperature: string;
  action: string;
  smokerTarget: string;
}

/** A Cut as typed. `foodPort` is '' until one is chosen. */
export interface CutDraft {
  key: string;
  name: string;
  meatType: string;
  weight: string;
  foodPort: string;
  milestones: MilestoneDraft[];
}

/** What the start form holds: every field as typed. */
export interface StartCookInput {
  name: string;
  smokerTarget: string;
  cuts: CutDraft[];
}

export const EMPTY_START_COOK: StartCookInput = {
  name: '',
  smokerTarget: '',
  cuts: [],
};

export type CutField = 'name' | 'meatType' | 'weight' | 'foodPort';
export type MilestoneField = 'temperature' | 'action' | 'smokerTarget';

/** The error key of a Cut's field, or of the Cut itself. */
export function cutErrorKey(cutKey: string, field?: CutField): string {
  return field ? `cuts.${cutKey}.${field}` : `cuts.${cutKey}`;
}

/** The error key of a Milestone's field. */
export function milestoneErrorKey(
  cutKey: string,
  milestoneKey: string,
  field: MilestoneField
): string {
  return `cuts.${cutKey}.milestones.${milestoneKey}.${field}`;
}

/**
 * Messages by field: `name`, `smokerTarget`, and the keys of cutErrorKey and
 * milestoneErrorKey.
 */
export type StartCookErrors = Record<string, string>;

export function newMilestone(key: string): MilestoneDraft {
  return { key, temperature: '', action: '', smokerTarget: '' };
}

/** A new Cut on the first Food Port no other Cut has ('' when all four are taken). */
export function newCut(key: string, others: readonly CutDraft[]): CutDraft {
  const taken = new Set(others.map(cut => cut.foodPort));
  const port = FOOD_PORTS.find(p => !taken.has(String(p)));
  return {
    key,
    name: '',
    meatType: '',
    weight: '',
    foodPort: port === undefined ? '' : String(port),
    milestones: [],
  };
}

/** A blank field is absent; anything else must be a finite number. */
function parseNumber(value: string): number | undefined | 'invalid' {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}

function parseFoodPort(value: string): FoodPort | undefined {
  return FOOD_PORTS.find(port => String(port) === value);
}

export function validateStartCook(
  input: StartCookInput,
  unit: TemperatureUnit = 'fahrenheit'
): StartCookErrors {
  const errors: Record<string, string | undefined> = {
    name: validateLabel('Name', input.name),
  };

  const target = parseNumber(input.smokerTarget);
  if (target === 'invalid' || (target !== undefined && !inRange(toFahrenheit(target, unit), 0))) {
    errors['smokerTarget'] =
      `Smoker target must be a number from ${toDisplayUnit(0, unit)} to ${toDisplayUnit(SMOKER_TARGET_MAX, unit)} ${unitSymbol(unit)}.`;
  }

  return withoutBlanks({ ...errors, ...validateCuts(input.cuts, unit) });
}

/**
 * The Cut and Milestone rules, by the keys of cutErrorKey and
 * milestoneErrorKey: the start form's and the Cook page's Edit targets (#624, #1069).
 */
export function validateCuts(cuts: readonly CutDraft[], unit: TemperatureUnit): StartCookErrors {
  const errors: Record<string, string | undefined> = {};
  const ports = new Set<string>();
  for (const cut of cuts) {
    errors[cutErrorKey(cut.key, 'name')] = validateLabel('Name', cut.name);
    errors[cutErrorKey(cut.key, 'meatType')] = validateLabel('Kind of meat', cut.meatType);
    const weight = parseNumber(cut.weight);
    if (weight === 'invalid' || (weight !== undefined && !(weight > 0 && weight <= WEIGHT_MAX))) {
      errors[cutErrorKey(cut.key, 'weight')] =
        `Weight must be a number above 0 and at most ${WEIGHT_MAX}.`;
    }
    if (parseFoodPort(cut.foodPort) === undefined) {
      errors[cutErrorKey(cut.key, 'foodPort')] = 'Choose a Food Port.';
    } else if (ports.has(cut.foodPort)) {
      errors[cutErrorKey(cut.key, 'foodPort')] = `Food Port ${cut.foodPort} has more than one Cut.`;
    }
    ports.add(cut.foodPort);

    for (const m of cut.milestones) {
      const temperature = parseNumber(m.temperature);
      if (temperature === undefined) {
        errors[milestoneErrorKey(cut.key, m.key, 'temperature')] = 'Temperature is required.';
      } else if (temperature === 'invalid') {
        errors[milestoneErrorKey(cut.key, m.key, 'temperature')] = 'Temperature must be a number.';
      }
      if (m.action.trim() === '') {
        errors[milestoneErrorKey(cut.key, m.key, 'action')] = 'Action is required.';
      }
      const smoker = parseNumber(m.smokerTarget);
      if (
        smoker === 'invalid' ||
        (smoker !== undefined && !inRange(toFahrenheit(smoker, unit), 0, true))
      ) {
        errors[milestoneErrorKey(cut.key, m.key, 'smokerTarget')] =
          `Smoker target must be a number above ${toDisplayUnit(0, unit)} and at most ${toDisplayUnit(SMOKER_TARGET_MAX, unit)} ${unitSymbol(unit)}.`;
      }
    }
  }
  return withoutBlanks(errors);
}

function withoutBlanks(errors: Record<string, string | undefined>): StartCookErrors {
  return Object.fromEntries(
    Object.entries(errors).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

/** Within [min, SMOKER_TARGET_MAX] °F; above min, not at it, when `exclusive`. */
function inRange(fahrenheit: number, min: number, exclusive = false): boolean {
  return (exclusive ? fahrenheit > min : fahrenheit >= min) && fahrenheit <= SMOKER_TARGET_MAX;
}

/**
 * The POST /cooks body for a valid input. `id` is the start intent's
 * idempotency key; a blank smoker target, weight or Milestone Smoker Target is
 * left out, and so is `cuts` when there are none. Temperatures are typed in
 * the device's `unit` and sent in °F.
 */
export function toStartCookRequest(
  id: string,
  deviceId: string,
  input: StartCookInput,
  unit: TemperatureUnit = 'fahrenheit'
): StartCookRequest {
  const body: StartCookRequest = {
    id,
    deviceId,
    name: input.name.trim(),
  };
  const target = parseNumber(input.smokerTarget);
  if (typeof target === 'number') body.smokerTarget = toFahrenheit(target, unit);
  if (input.cuts.length > 0) body.cuts = input.cuts.map(cut => toCutInput(cut, unit));
  return body;
}

/**
 * A Cook's Cuts as the Cuts editor holds them (#624): the ids are the keys,
 * temperatures in the device's `unit`, and a blank for what a Cut or
 * Milestone does not have.
 */
export function toCutDrafts(cuts: readonly Cut[] | undefined, unit: TemperatureUnit): CutDraft[] {
  return [...(cuts ?? [])]
    .sort((a, b) => a.foodPort - b.foodPort)
    .map(cut => ({
      key: cut.id,
      name: cut.name,
      meatType: cut.meatType,
      weight: cut.weight === undefined ? '' : String(cut.weight),
      foodPort: String(cut.foodPort),
      milestones: [...cut.milestones]
        .sort((a, b) => a.temperature - b.temperature)
        .map(m => ({
          key: m.id,
          temperature: displayed(m.temperature, unit),
          action: m.action,
          smokerTarget: m.smokerTarget === undefined ? '' : displayed(m.smokerTarget, unit),
        })),
    }));
}

function displayed(fahrenheit: number, unit: TemperatureUnit): string {
  return String(toDisplayUnit(fahrenheit, unit));
}

/**
 * The PUT /cooks/{cookId}/targets body (#624): every Cut of `cuts`, and the
 * Cook's current `smokerTarget` (one left out is cleared). A Milestone
 * temperature still shown as it was is sent as the stored °F, not converted
 * back from the rounded number shown, so it does not count as an edit and
 * its state stays.
 */
export function toUpdateTargetsRequest(
  cuts: readonly CutDraft[],
  current: { smokerTarget?: number; cuts?: readonly Cut[] },
  unit: TemperatureUnit
): UpdateCookTargetsRequest {
  const stored = new Map(
    (current.cuts ?? []).flatMap(cut => cut.milestones.map(m => [m.id, m] as const))
  );
  const body: UpdateCookTargetsRequest = {
    cuts: cuts.map(cut => toCutInput(cut, unit, stored)),
  };
  if (current.smokerTarget !== undefined) body.smokerTarget = current.smokerTarget;
  return body;
}

type StoredMilestones = ReadonlyMap<string, { temperature: number; smokerTarget?: number }>;

function toCutInput(
  cut: CutDraft,
  unit: TemperatureUnit,
  stored: StoredMilestones = new Map()
): CutInput {
  const out: CutInput = {
    id: cut.key,
    name: cut.name.trim(),
    meatType: cut.meatType.trim(),
    // validateStartCook has checked the port; 1 is never reached for a valid input.
    foodPort: parseFoodPort(cut.foodPort) ?? 1,
    milestones: cut.milestones.map(m => toMilestoneInput(m, unit, stored.get(m.key))),
  };
  const weight = parseNumber(cut.weight);
  if (typeof weight === 'number') out.weight = weight;
  return out;
}

function toMilestoneInput(
  m: MilestoneDraft,
  unit: TemperatureUnit,
  stored: { temperature: number; smokerTarget?: number } | undefined
): MilestoneInput {
  const out: MilestoneInput = {
    id: m.key,
    temperature: sent(m.temperature, unit, stored?.temperature) ?? Number.NaN,
    action: m.action.trim(),
  };
  const smoker = sent(m.smokerTarget, unit, stored?.smokerTarget);
  if (smoker !== undefined) out.smokerTarget = smoker;
  return out;
}

/** A typed temperature in °F: the stored one when it is still shown as it was. */
function sent(
  typed: string,
  unit: TemperatureUnit,
  stored: number | undefined
): number | undefined {
  const value = parseNumber(typed);
  if (typeof value !== 'number') return undefined;
  if (stored !== undefined && value === toDisplayUnit(stored, unit)) return stored;
  return toFahrenheit(value, unit);
}

/** What the Cook page's Edit targets form holds (#1069): every field as typed, in the device's unit. */
export interface TargetsInput {
  smokerTarget: string;
  smokerRange: string;
  cuts: CutDraft[];
}

/** The Edit targets form filled from the Cook. */
export function toTargetsInput(
  cook: Pick<Cook, 'smokerTarget' | 'smokerRange' | 'cuts'>,
  unit: TemperatureUnit
): TargetsInput {
  return {
    smokerTarget: cook.smokerTarget === undefined ? '' : displayed(cook.smokerTarget, unit),
    smokerRange:
      cook.smokerRange === undefined ? '' : String(toDisplaySpread(cook.smokerRange, unit)),
    cuts: toCutDrafts(cook.cuts, unit),
  };
}

/**
 * Edit targets' checks (#1069): the Smoker Target as the start form and
 * PUT /smoker-target take it (blank clears it; else above 0 and at most
 * 1000 °F; PUT /targets itself also takes 0), the Smoker Range as
 * PUT /smoker-range takes it (above 0 and at most 200 °F; blank only when the
 * Cook had none and it is left so), and the Cut rules of the start form.
 */
export function validateTargets(
  input: TargetsInput,
  initial: TargetsInput,
  unit: TemperatureUnit
): StartCookErrors {
  const errors: Record<string, string | undefined> = {};
  const symbol = unitSymbol(unit);
  const target = parseNumber(input.smokerTarget);
  if (
    target === 'invalid' ||
    (target !== undefined && !inRange(toFahrenheit(target, unit), 0, true))
  ) {
    errors['smokerTarget'] =
      `Smoker target must be a number above ${toDisplayUnit(0, unit)} and at most ${toDisplayUnit(SMOKER_TARGET_MAX, unit)} ${symbol}.`;
  }
  const range = parseNumber(input.smokerRange);
  if (range === undefined) {
    if (input.smokerRange !== initial.smokerRange)
      errors['smokerRange'] = 'Smoker range is required.';
  } else if (
    range === 'invalid' ||
    !(range > 0 && spreadToFahrenheit(range, unit) <= SMOKER_RANGE_MAX)
  ) {
    errors['smokerRange'] =
      `Smoker range must be a number above 0 and at most ${toDisplaySpread(SMOKER_RANGE_MAX, unit)} ${symbol}.`;
  }
  return withoutBlanks({ ...errors, ...validateCuts(input.cuts, unit) });
}

/** What Save sends: the targets when the Smoker Target or a Cut changed, the range when it changed. */
export interface TargetsChange {
  targets: boolean;
  range: boolean;
}

/**
 * Which of Edit targets' two writes `input` needs, against the form as it
 * opened (toTargetsInput's, which has no spaces to trim).
 */
export function targetsChange(input: TargetsInput, initial: TargetsInput): TargetsChange {
  return {
    targets:
      input.smokerTarget.trim() !== initial.smokerTarget ||
      JSON.stringify(input.cuts) !== JSON.stringify(initial.cuts),
    range: input.smokerRange.trim() !== initial.smokerRange,
  };
}

/**
 * The PUT /cooks/{cookId}/targets body for Edit targets (#1069). `latest` is
 * the Cook as read at Save. A Smoker Target left as it opened sends the
 * latest one (another device may have set it since); one typed sends that, in
 * °F; a blank one is left out, which clears it.
 */
export function toEditTargetsRequest(
  input: TargetsInput,
  initial: TargetsInput,
  latest: { smokerTarget?: number; cuts?: readonly Cut[] },
  unit: TemperatureUnit
): UpdateCookTargetsRequest {
  const typed = parseNumber(input.smokerTarget);
  const smokerTarget =
    input.smokerTarget.trim() === initial.smokerTarget
      ? latest.smokerTarget
      : typeof typed === 'number'
        ? toFahrenheit(typed, unit)
        : undefined;
  return toUpdateTargetsRequest(input.cuts, { cuts: latest.cuts, smokerTarget }, unit);
}

/** The PUT /cooks/{cookId}/smoker-range body for a valid typed range, in ± °F. */
export function toSmokerRange(input: TargetsInput, unit: TemperatureUnit): number {
  const range = parseNumber(input.smokerRange);
  // validateTargets has checked it; NaN is never reached for a valid input.
  return typeof range === 'number' ? spreadToFahrenheit(range, unit) : Number.NaN;
}

/**
 * Where a 400 VALIDATION_ERROR about `cuts` belongs on the form: the error key
 * of the field it names (cutErrorKey / milestoneErrorKey), or undefined when
 * the message is not about a Cut. The API names the rule, not the Cut, so the
 * Cut or Milestone is the first in `cuts` (the body sent) that breaks it, in
 * the API's order; the first one when none does by the form's reading.
 */
export function cutProblemKey(message: string, cuts: readonly CutInput[]): string | undefined {
  if (!message.startsWith('cuts') || cuts.length === 0) return undefined;
  const cutRule = CUT_RULES.find(rule => rule.pattern.test(message));
  if (cutRule) {
    const seen = new Set<number>();
    const cut =
      cuts.find(c => {
        const broken = cutRule.breaks(c, seen);
        seen.add(c.foodPort);
        return broken;
      }) ?? cuts[0];
    return cutErrorKey(cut.id, cutRule.field);
  }
  const milestoneRule = MILESTONE_RULES.find(rule => rule.pattern.test(message));
  if (milestoneRule) {
    for (const cut of cuts) {
      const m = cut.milestones.find(milestoneRule.breaks);
      if (m) return milestoneErrorKey(cut.id, m.id, milestoneRule.field);
    }
    const first = cuts.find(cut => cut.milestones.length > 0);
    return first
      ? milestoneErrorKey(first.id, first.milestones[0].id, milestoneRule.field)
      : cutErrorKey(cuts[0].id);
  }
  return cutErrorKey(cuts[0].id);
}

const blank = (value: unknown) => typeof value !== 'string' || value.trim() === '';
const tooLong = (value: unknown) => typeof value === 'string' && value.trim().length > 100;

const CUT_RULES: {
  pattern: RegExp;
  field: CutField;
  breaks: (cut: CutInput, seenPorts: Set<number>) => boolean;
}[] = [
  {
    pattern: /Cut name|Cut needs a name/,
    field: 'name',
    breaks: c => blank(c.name) || tooLong(c.name),
  },
  {
    pattern: /kind of meat/,
    field: 'meatType',
    breaks: c => blank(c.meatType) || tooLong(c.meatType),
  },
  {
    pattern: /Cut weight/,
    field: 'weight',
    breaks: c =>
      c.weight !== undefined &&
      !(Number.isFinite(c.weight) && c.weight > 0 && c.weight <= WEIGHT_MAX),
  },
  {
    pattern: /Food Port/,
    field: 'foodPort',
    breaks: (c, seen) => !FOOD_PORTS.includes(c.foodPort) || seen.has(c.foodPort),
  },
];

const MILESTONE_RULES: {
  pattern: RegExp;
  field: MilestoneField;
  breaks: (m: MilestoneInput) => boolean;
}[] = [
  {
    pattern: /Milestone needs a temperature/,
    field: 'temperature',
    breaks: m => !Number.isFinite(m.temperature),
  },
  { pattern: /Milestone needs an action/, field: 'action', breaks: m => blank(m.action) },
  {
    pattern: /Milestone Smoker Target/,
    field: 'smokerTarget',
    breaks: m =>
      m.smokerTarget !== undefined &&
      !(
        Number.isFinite(m.smokerTarget) &&
        m.smokerTarget > 0 &&
        m.smokerTarget <= SMOKER_TARGET_MAX
      ),
  },
];
