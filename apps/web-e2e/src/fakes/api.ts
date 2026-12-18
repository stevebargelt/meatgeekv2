import { randomBytes, randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import type { components, operations } from '@meatgeekv2/api-specs/types';
// The route's own body rules (CODING_STANDARDS.md, "Fakes mirror the API"), so
// the fake cannot accept a body the API refuses. A test fake reaching into the
// API's source is the point here, so the project boundary is waived for it.
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  validateCookTargets,
  type ValidCookTargets,
} from '../../../api/src/functions/cooks/cook-requests';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { invalidSmokerRange } from '../../../api/src/functions/cooks/active-cook/smoker-rule';
import { FROZEN_NOW_MS, frozenIso } from './clock';
import { corsHeaders, fulfillPreflight } from './http';

type Schemas = components['schemas'];
export type Device = Schemas['Device'];
export type Cook = Schemas['Cook'];
export type Cut = Schemas['Cut'];
export type SmokerTargetChange = Schemas['SmokerTargetChange'];
export type CookChart = Schemas['CookChart'];
export type StartCookRequest = Schemas['StartCookRequest'];
export type UpdateCookTargetsRequest = Schemas['UpdateCookTargetsRequest'];
export type ClaimDeviceRequest = Schemas['ClaimDeviceRequest'];
export type SignalRConnectionInfo = Schemas['SignalRConnectionInfo'];
export type TemperatureReading = Schemas['TemperatureReading'];

/**
 * The JSON body the spec declares for one operation and status. Every
 * response below is built against this, so a fake that drifts from
 * libs/api-specs/spec/openapi.yaml fails `nx run web-e2e:typecheck`.
 */
type Json<
  Op extends keyof operations,
  Status extends keyof operations[Op]['responses'],
> = operations[Op]['responses'][Status] extends { content: { 'application/json': infer Body } }
  ? Body
  : never;

/** One request the fake received. */
export interface RecordedRequest {
  method: string;
  /** The path after `/api`, e.g. `/cooks/abc/stop`. */
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
  body: unknown;
}

/** One-minute buckets: the chart's finest resolution. */
export const BUCKET_SECONDS = 60;
/**
 * The Smoker Range a cook starts with when the Owner set no default, as POST
 * /cooks does (DEFAULT_SMOKER_RANGE in apps/api/src/functions/cooks/active-cook/smoker-rule.ts).
 * The fake user has none.
 */
const DEFAULT_SMOKER_RANGE = 25;
/**
 * The fake back-dates a new cook's start by this many whole buckets, so its
 * chart already has that many completed buckets before any reading the test
 * pushes. A pushed reading is drawn only after the last bucket's end.
 */
export const CHART_BUCKETS = 3;

export interface FakeApiOptions {
  apiBaseUrl: string;
  device: Device;
  /** The SignalR connection info POST /negotiate returns. */
  negotiate: SignalRConnectionInfo;
  /** The stored reading GET /temperatures/current answers; none (404) if unset. */
  currentReading?: TemperatureReading;
  /** Answer POST /negotiate with this error status instead of the connection info. */
  negotiateError?: 401;
  /**
   * HAR-141: the device starts unclaimed, claimable with this code (as the
   * device shows it, `XXXX-XXXX-XXXX`). Unset: it is the user's already.
   */
  claimCode?: string;
  /**
   * The Cuts a started cook carries, as the API would have stored them with
   * their Milestones' states (#358). Unset: the Cuts POST /cooks sent, every
   * Milestone pending.
   */
  cuts?: Cut[];
  /**
   * Smoker Target changes the Owner makes on iOS right after a cook starts
   * (PUT /cooks/{cookId}/targets, #372), given the cook's start: each joins the
   * stored history after POST /cooks has answered, and the last becomes its
   * current Smoker Target. POST /cooks itself answers as the API does.
   */
  smokerTargetChanges?: (startTime: string) => SmokerTargetChange[];
}

/**
 * An in-memory API on `page.route`, implementing only the routes the main
 * path uses. Anything else is answered 404 and listed in `unexpected`. Its
 * times are FROZEN_NOW_MS (clock.ts), never the real clock.
 */
export class FakeApi {
  readonly requests: RecordedRequest[] = [];
  readonly unexpected: string[] = [];
  readonly cooks = new Map<string, Cook>();
  /** Whether the device is the user's: listed, and its routes answer. */
  claimed: boolean;
  /**
   * Buckets the API stored after a cook's first CHART_BUCKETS, as when the
   * Device kept sending while the page was away (#872). Set it to change what
   * the next GET /cooks/{cookId}/chart answers.
   */
  bucketsStoredSince = 0;
  constructor(private readonly options: FakeApiOptions) {
    this.claimed = options.claimCode === undefined;
  }

  async install(page: Page): Promise<void> {
    await page.route(`${this.options.apiBaseUrl}/**`, route => this.handle(route));
  }

  calls(method: string, path: string): RecordedRequest[] {
    return this.requests.filter(r => r.method === method && r.path === path);
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === 'OPTIONS') return fulfillPreflight(route);

    const url = new URL(request.url());
    const path = url.pathname.slice(new URL(this.options.apiBaseUrl).pathname.length);
    const raw = request.postData();
    const recorded: RecordedRequest = {
      method: request.method(),
      path,
      query: url.searchParams,
      authorization: request.headers()['authorization'],
      body: raw ? JSON.parse(raw) : undefined,
    };
    this.requests.push(recorded);

    const reply = (status: number, body: unknown) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: { ...corsHeaders(route), 'x-request-id': traceId() },
        body: JSON.stringify(body),
      });

    const method = recorded.method;
    const match = (pattern: RegExp) => path.match(pattern)?.slice(1).map(decodeURIComponent);
    let params: string[] | undefined;

    if (method === 'GET' && path === '/devices') {
      return reply(200, this.listDevices());
    }
    if (method === 'POST' && path === '/devices/claim') {
      const claimed = this.claim(recorded.body as ClaimDeviceRequest);
      return claimed ? reply(201, claimed) : reply(403, claimRefused());
    }
    if (method === 'GET' && (params = match(/^\/devices\/([^/]+)$/))) {
      return this.owns(params[0])
        ? reply(200, this.getDevice())
        : // As get-device.ts (deviceNotFound): NOT_FOUND, unlike DELETE's DEVICE_NOT_FOUND.
          reply(404, notFound('NOT_FOUND'));
    }
    if (method === 'DELETE' && (params = match(/^\/devices\/([^/]+)$/))) {
      if (!this.owns(params[0])) return reply(404, notFound('DEVICE_NOT_FOUND'));
      const cooking = [...this.cooks.values()].some(
        c => c.deviceId === params?.[0] && c.status === 'active'
      );
      if (cooking) return reply(409, cookActive());
      this.claimed = false;
      return route.fulfill({
        status: 204,
        headers: { ...corsHeaders(route), 'x-request-id': traceId() },
      });
    }
    if (method === 'GET' && path === '/cooks') {
      return reply(200, this.listCooks(url.searchParams.get('status')));
    }
    if (method === 'POST' && path === '/cooks') {
      return reply(201, this.startCook(recorded.body as StartCookRequest));
    }
    if (method === 'GET' && (params = match(/^\/cooks\/([^/]+)$/))) {
      const cook = this.cooks.get(params[0]);
      return cook ? reply(200, this.getCook(cook)) : reply(404, notFound('NOT_FOUND'));
    }
    if (method === 'POST' && (params = match(/^\/cooks\/([^/]+)\/stop$/))) {
      const cook = this.cooks.get(params[0]);
      return cook ? reply(200, this.stopCook(cook)) : reply(404, notFound('NOT_FOUND'));
    }
    if (method === 'PUT' && (params = match(/^\/cooks\/([^/]+)\/targets$/))) {
      // As update-cook-targets.ts: the body's rules first (the route's own
      // validateCookTargets), then 404, then 409.
      const validated = validateCookTargets(recorded.body);
      if (!validated.ok) return reply(400, validationError(validated.message));
      const cook = this.cooks.get(params[0]);
      if (!cook) return reply(404, notFound('NOT_FOUND'));
      if (cook.status !== 'active') return reply(409, cookNotActive());
      return reply(200, this.updateTargets(cook, validated.value));
    }
    if (method === 'PUT' && (params = match(/^\/cooks\/([^/]+)\/smoker-range$/))) {
      // As update-cook-smoker.ts: the body's rules first (the route's own
      // invalidSmokerRange), then 404, then 409.
      const range = smokerRangeOf(recorded.body);
      if (!range.ok) return reply(400, validationError(range.message));
      const cook = this.cooks.get(params[0]);
      if (!cook) return reply(404, notFound('NOT_FOUND'));
      if (cook.status !== 'active') return reply(409, cookNotActive());
      cook.smokerRange = range.value;
      return reply(200, cook);
    }
    if (
      method === 'POST' &&
      (params = match(/^\/cooks\/([^/]+)\/milestones\/([^/]+)\/acknowledge$/))
    ) {
      // As acknowledge-milestone.ts: an unknown Cook is 404, one not running
      // 409, and only then an unknown Milestone 404.
      const cook = this.cooks.get(params[0]);
      if (!cook) return reply(404, notFound('NOT_FOUND'));
      if (cook.status !== 'active') return reply(409, cookNotActive());
      const milestoneId = params[1];
      const milestone = cook.cuts?.flatMap(c => c.milestones).find(m => m.id === milestoneId);
      if (!milestone) return reply(404, notFound('NOT_FOUND'));
      return reply(200, this.acknowledgeMilestone(cook, milestone));
    }
    if (method === 'GET' && (params = match(/^\/cooks\/([^/]+)\/chart$/))) {
      const cook = this.cooks.get(params[0]);
      return cook ? reply(200, this.chart(cook)) : reply(404, notFound('NOT_FOUND'));
    }
    if (method === 'GET' && (params = match(/^\/temperatures\/current\/([^/]+)$/))) {
      const stored = this.options.currentReading;
      if (stored && params[0] === this.options.device.id) return reply(200, stored);
      // No reading is stored: the live panel waits for the one the test pushes.
      return reply(
        404,
        notFound(params[0] === this.options.device.id ? 'NO_READINGS' : 'DEVICE_NOT_FOUND')
      );
    }
    if (method === 'POST' && path === '/negotiate') {
      const error = this.options.negotiateError;
      if (error) return reply(error, unauthenticated());
      return reply(200, this.negotiate());
    }

    this.unexpected.push(`${recorded.method} ${path}${url.search}`);
    return reply(404, notFound('NOT_FOUND'));
  }

  private owns(deviceId: string): boolean {
    return this.claimed && deviceId === this.options.device.id;
  }

  private listDevices(): Json<'getDevices', 200> {
    return { devices: this.claimed ? [this.options.device] : [] };
  }

  /**
   * The device, now the user's, when it is unclaimed and `body` carries its
   * id and code (case, spaces and hyphens ignored, as the API does); else
   * undefined, a refusal. A claimed code is used up: it never claims again.
   */
  private claim(body: ClaimDeviceRequest): Json<'claimDevice', 201> | undefined {
    const code = this.options.claimCode;
    const normalize = (value: string) => value.replace(/[\s-]/g, '').toUpperCase();
    if (
      this.claimed ||
      code === undefined ||
      body.deviceId !== this.options.device.id ||
      normalize(body.claimCode) !== normalize(code)
    ) {
      return undefined;
    }
    this.claimed = true;
    this.options.claimCode = undefined;
    // The stored device takes the name and location the claim sent.
    const device: Device = { ...this.options.device, name: body.name.trim() };
    delete device.location;
    if (body.location !== undefined) device.location = body.location;
    this.options.device = device;
    // HAR-143: as the real route, the claim answers without the live connection.
    const claimed = { ...device };
    delete claimed.connection;
    return claimed;
  }

  private getDevice(): Json<'getDevice', 200> {
    return this.options.device;
  }

  private listCooks(status: string | null): Json<'listCooks', 200> {
    const cooks = [...this.cooks.values()].filter(c => status === null || c.status === status);
    return { cooks, limit: 100, hasMore: false };
  }

  private startCook(body: StartCookRequest): Json<'startCook', 201> {
    const start = new Date(FROZEN_NOW_MS - CHART_BUCKETS * BUCKET_SECONDS * 1000);
    start.setUTCSeconds(0, 0);
    const cook: Cook = {
      id: body.id,
      userId: this.options.device.userId,
      deviceId: body.deviceId,
      name: body.name.trim(),
      status: 'active',
      startTime: start.toISOString(),
    };
    // As POST /cooks (startSmoker in smoker-rule.ts): the start's Smoker Target
    // is the history's only value, set at the start, and Smoker Ready pending.
    if (body.smokerTarget !== undefined) cook.smokerTarget = body.smokerTarget;
    cook.smokerTargets =
      body.smokerTarget === undefined
        ? []
        : [{ temperature: body.smokerTarget, setAt: cook.startTime }];
    cook.smokerRange = DEFAULT_SMOKER_RANGE;
    cook.smokerReady = { state: 'pending' };
    const cuts: Cut[] | undefined =
      this.options.cuts ??
      body.cuts?.map(cut => ({
        ...cut,
        name: cut.name.trim(),
        meatType: cut.meatType.trim(),
        milestones: cut.milestones.map(milestone => ({ ...milestone, state: 'pending' })),
      }));
    if (cuts !== undefined) cook.cuts = structuredClone(cuts);
    const answer = structuredClone(cook);
    // Then the Owner's later changes, as PUT /cooks/{cookId}/targets stores
    // them: each joins the history, the last is the current Smoker Target and
    // makes Smoker Ready pending again. GET /cooks/{cookId} returns them.
    const changes = this.options.smokerTargetChanges?.(cook.startTime) ?? [];
    for (const change of changes) {
      cook.smokerTargets = [...(cook.smokerTargets ?? []), change];
      cook.smokerTarget = change.temperature;
      cook.smokerReady = { state: 'pending' };
    }
    this.cooks.set(cook.id, cook);
    return answer;
  }

  private getCook(cook: Cook): Json<'getCook', 200> {
    return cook;
  }

  /**
   * As PUT /cooks/{cookId}/targets (update-cook-targets.ts): the body's Cuts
   * replace the stored ones. A Milestone keeps its state while its temperature
   * and its Cut's Food Port stay; else it is pending again (`editCuts` in
   * apps/api/src/functions/cooks/active-cook/milestone-rule.ts). A new Smoker
   * Target joins the history; one left out is cleared.
   */
  private updateTargets(cook: Cook, body: ValidCookTargets): Json<'updateCookTargets', 200> {
    const stored = new Map(
      (cook.cuts ?? []).flatMap(cut =>
        cut.milestones.map(m => [m.id, { milestone: m, foodPort: cut.foodPort }] as const)
      )
    );
    cook.cuts = body.cuts.map(cut => ({
      ...cut,
      name: cut.name.trim(),
      meatType: cut.meatType.trim(),
      milestones: cut.milestones.map(input => {
        const before = stored.get(input.id);
        const kept =
          before !== undefined &&
          before.milestone.temperature === input.temperature &&
          before.foodPort === cut.foodPort;
        if (!kept) return { ...input, state: 'pending' as const };
        const { reachedAt, acknowledgedAt, state } = before.milestone;
        return {
          ...input,
          state,
          ...(reachedAt ? { reachedAt } : {}),
          ...(acknowledgedAt ? { acknowledgedAt } : {}),
        };
      }),
    }));
    if (body.smokerTarget === undefined) delete cook.smokerTarget;
    else this.setSmokerTarget(cook, body.smokerTarget);
    return cook;
  }

  /**
   * As POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge: a reached
   * Milestone is acknowledged now, and its Smoker Target becomes the Cook's.
   */
  private acknowledgeMilestone(
    cook: Cook,
    milestone: Cut['milestones'][number]
  ): Json<'acknowledgeMilestone', 200> {
    if (milestone.state === 'reached') {
      milestone.state = 'acknowledged';
      milestone.acknowledgedAt = frozenIso();
      if (milestone.smokerTarget !== undefined) this.setSmokerTarget(cook, milestone.smokerTarget);
    }
    return cook;
  }

  private setSmokerTarget(cook: Cook, temperature: number) {
    if (cook.smokerTarget === temperature) return;
    cook.smokerTarget = temperature;
    cook.smokerTargets = [...(cook.smokerTargets ?? []), { temperature, setAt: frozenIso() }];
    cook.smokerReady = { state: 'pending' };
  }

  private stopCook(cook: Cook): Json<'stopCook', 200> {
    if (cook.status === 'active') {
      cook.status = 'completed';
      cook.endTime = frozenIso();
    }
    return cook;
  }

  /**
   * CHART_BUCKETS one-minute buckets of the Smoker Probe and Food 1 from the
   * cook's start, then `bucketsStoredSince` more.
   */
  private chart(cook: Cook): Json<'getCookChart', 200> {
    const start = Date.parse(cook.startTime);
    return {
      cookId: cook.id,
      deviceId: cook.deviceId,
      startTime: cook.startTime,
      ...(cook.endTime ? { endTime: cook.endTime } : {}),
      bucketSeconds: BUCKET_SECONDS,
      points: Array.from({ length: CHART_BUCKETS + this.bucketsStoredSince }, (_, i) => ({
        t: new Date(start + i * BUCKET_SECONDS * 1000).toISOString(),
        smoker: { min: 218 + i, max: 226 + i, avg: 222 + i },
        food1: { min: 120 + 5 * i, max: 124 + 5 * i, avg: 122 + 5 * i },
      })),
    };
  }

  private negotiate(): Json<'negotiate', 200> {
    return this.options.negotiate;
  }
}

type ErrorResponse = Json<'getCook', 404>;

/** X-Request-ID as the API sends it: a W3C trace id (stampTraceRequestId in
 *  apps/api/src/shared/telemetry/trace-request-id.ts), new per call since the
 *  web sends no traceparent yet. */
function traceId(): string {
  return randomBytes(16).toString('hex');
}

function unauthenticated(): ErrorResponse {
  return { error: 'UNAUTHENTICATED', message: 'Unauthenticated.', requestId: randomUUID() };
}

function claimRefused(): Json<'claimDevice', 403> {
  return {
    error: 'CLAIM_REFUSED',
    message: 'Device could not be claimed with that code',
    requestId: randomUUID(),
  };
}

function cookActive(): Json<'deleteDevice', 409> {
  return {
    error: 'COOK_ACTIVE',
    message: 'Stop the active cook before releasing this device',
    requestId: randomUUID(),
  };
}

function validationError(message: string): Json<'updateCookTargets', 400> {
  return { error: 'VALIDATION_ERROR', message, requestId: randomUUID() };
}

/** As update-cook-smoker.ts `valueOf` for the range: the range, or the 400 message. */
function smokerRangeOf(
  body: unknown
): { ok: true; value: number } | { ok: false; message: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, message: 'Request body must be a JSON object' };
  }
  const extra = Object.keys(body).find(key => key !== 'smokerRange');
  if (extra !== undefined) return { ok: false, message: `${extra} is not a field of this request` };
  const value: unknown = 'smokerRange' in body ? body.smokerRange : undefined;
  if (value === undefined) return { ok: false, message: 'smokerRange is required' };
  const invalid = invalidSmokerRange(value);
  if (invalid !== undefined || typeof value !== 'number') {
    return { ok: false, message: `smokerRange: ${invalid ?? 'must be a number'}` };
  }
  return { ok: true, value };
}

function cookNotActive(): Json<'updateCookTargets', 409> {
  return { error: 'COOK_NOT_ACTIVE', message: 'The cook is not active.', requestId: randomUUID() };
}

function notFound(error: ErrorResponse['error']): ErrorResponse {
  return { error, message: `Not found (${error}).`, requestId: randomUUID() };
}
