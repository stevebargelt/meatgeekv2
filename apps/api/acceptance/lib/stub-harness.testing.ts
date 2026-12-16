/**
 * HAR-11 — the harness of the live acceptance self-test (#749: one spec file per proof group
 * imports it). Runs under ordinary
 * `nx test api`, never against a deployed system: it starts an in-process HTTP
 * stub that imitates the cooks, devices, recipes, temperatures and users routes and drives the REAL runner and the REAL
 * proof files (discovered from ./proofs) against it.
 *
 * HAR-44: `simdevice` is replaced by a small Node script written to a temp dir
 * (see {@link writeFakeSimdevice}); the stub serves the reading it "sent" for
 * the simulated device once a few polls have gone by.
 *
 * HAR-45: the stub also keeps a volume of readings for the simulated device.
 * A fake top-up run tells the stub how many it "sent" (an unauthenticated POST
 * to `/api/__simdevice/sent`, which only the stub has), and the stub makes them
 * readable over the next few polls of the device's current reading, or never.
 * HAR-75: history pages by continuation token, and `offset` is a 400.
 *
 * HAR-87: the chart device (HAR-84) is configured in every whole-suite run. By
 * default the stub starts with it registered and a completed 12 h cook on it
 * whose chart is covered, the steady state live since #348; `chartCook` starts
 * it with no cook (a first run), an active one (due to stop or not yet), a
 * completed one too short to measure, or an uncovered one. A fake chart top-up (`--start …
 * --step 5s`) is reported to the stub, which covers that cook's chart after a
 * few chart reads.
 *
 * HAR-120: nothing here waits on real time. Every wait in the proofs and the
 * runner goes through ../lib/clock, and each test runs on a {@link FakeClock}:
 * a proof's `sleep` (a poll interval, a retry delay, the grace window, the
 * rest of a cap) ends once the stub has answered everything it was sent and
 * every SignalR client has taken what was pushed to it (`stub.settled()`), and
 * then moves the fake time on by exactly that long. A deadline racing a real
 * event (`within`, the per-request limit, the simdevice kill) fires only when
 * the fake time reaches it, which a test does on purpose with `advance`. So
 * the live intervals, caps and messages are exercised as they are, and the
 * result does not depend on how fast the machine is. The stub has no timers of
 * its own: a held SignalR poll is answered by the next message, the next poll
 * or the stub closing, and a sent reading is pushed when the fake simdevice
 * reports it.
 *
 * HAR-138: DPS mode. The env a simdevice child gets is read off the `spawn`
 * call itself (a pass-through spy); `readClaimCode` runs fake claim-code
 * scripts, and its 30 s kill fires only on the fake clock.
 */
import { createHash, randomUUID } from 'crypto';
import { EventEmitter, once } from 'events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { PassThrough } from 'stream';
import type { DeviceConfiguration } from '@meatgeekv2/api-interfaces';
import { validateUpdateDevice } from '../../src/functions/devices/device-requests';
import { REQUEST_CHARGE_HEADER } from '../../src/shared/cosmos/request-charge';
import { DEFAULT_USER_PREFERENCES } from '../../src/shared/cosmos/users-repository';
import { traceIdOf } from '../../src/shared/telemetry/trace-request-id';
import type { Clock } from './clock';
import { setClock } from './clock';
import type { ProofGroup } from './proof';
import { runAcceptance, RunResult } from './runner';
import { START_RETRY, within } from './signalr';
import type { ChildProcess, Spawn } from '@meatgeekv2/live-proofs';
import { realSpawn, setSpawn } from '@meatgeekv2/live-proofs';
import { TWIN_POLL } from '../proofs/device-twin.proof';
import { MADE_UP_PHONE_TOKEN_ID } from './notification-steps';
import { ISOLATION_WAIT } from '../proofs/signalr-isolation.proof';
import { LIVE_WAIT } from '../proofs/signalr-live-temperature.proof';
import { ROUNDTRIP_POLL } from '../proofs/telemetry-roundtrip.proof';
import { WINDOW } from '../proofs/history-cookid.proof';
import { VOLUME } from '../proofs/telemetry-volume.proof';
import { CHART } from '../proofs/volume-cook-chart.proof';

type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

/**
 * HAR-120: the clock every test runs on. Time stands still unless a proof
 * sleeps or a test calls {@link FakeClock.advance}.
 *
 * - `sleep(ms)` first waits for {@link FakeClock.settle} (the stub's
 *   `settled()`: no request unanswered, nothing pushed that a SignalR client
 *   has not taken), then moves the time to its end, firing every timer due by
 *   then in order. An aborted sleep never moves the time.
 * - `after(ms, fire)` fires only when the time reaches it: through a sleep, or
 *   a test's `advance`.
 *
 * `slept` lists each sleep that ran to its end, so a test can check the exact
 * intervals a proof waited.
 */
export class FakeClock implements Clock {
  /** When every test's fake time starts: a fixed instant, never the wall clock. */
  static readonly EPOCH = Date.UTC(2026, 10, 19, 17, 0, 0);
  private time = FakeClock.EPOCH;
  private sequence = 0;
  private readonly timers: Array<{
    readonly due: number;
    readonly ms: number;
    readonly seq: number;
    readonly fire: () => void;
    readonly deadline: boolean;
  }> = [];
  private readonly armedWaiters: Array<{ ms: number; resolve: () => void }> = [];
  /** What a sleep waits for before the time moves. */
  settle: () => Promise<void> = () => Promise.resolve();
  readonly slept: number[] = [];

  now(): number {
    return this.time;
  }

  monotonic(): number {
    return this.time - FakeClock.EPOCH;
  }

  after(ms: number, fire: () => void): () => void {
    const cancel = this.add(ms, fire, true);
    for (const waiter of this.armedWaiters.filter(w => w.ms === ms)) {
      this.armedWaiters.splice(this.armedWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
    return cancel;
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const due = this.time + ms;
    await new Promise<void>(resolve => {
      const cancel = this.add(
        ms,
        () => {
          this.slept.push(ms);
          resolve();
        },
        false
      );
      signal?.addEventListener(
        'abort',
        () => {
          cancel();
          resolve();
        },
        { once: true }
      );
      void this.settle().then(() => {
        if (!signal?.aborted) this.advanceTo(due);
      });
    });
  }

  /** Move the time on by `ms`, firing every timer due by then, in order. */
  advance(ms: number): void {
    this.advanceTo(this.time + ms);
  }

  /** The time left on each pending deadline (`after`), soonest first. */
  deadlines(): number[] {
    return this.timers.filter(t => t.deadline).map(t => t.due - this.time);
  }

  /** Resolves once a deadline of exactly `ms` is pending (now or later). */
  armed(ms: number): Promise<void> {
    if (this.timers.some(t => t.deadline && t.ms === ms)) return Promise.resolve();
    return new Promise(resolve => this.armedWaiters.push({ ms, resolve }));
  }

  private add(ms: number, fire: () => void, deadline: boolean): () => void {
    const timer = { due: this.time + ms, ms, seq: this.sequence++, fire, deadline };
    this.timers.push(timer);
    this.timers.sort((a, b) => a.due - b.due || a.seq - b.seq);
    return () => {
      const at = this.timers.indexOf(timer);
      if (at >= 0) this.timers.splice(at, 1);
    };
  }

  private advanceTo(target: number): void {
    while (this.timers.length > 0 && this.timers[0].due <= target) {
      const timer = this.timers.shift()!;
      this.time = Math.max(this.time, timer.due);
      timer.fire();
    }
    this.time = Math.max(this.time, target);
  }
}

export let fakeClock: FakeClock;
let restoreClock: (() => void) | undefined;

/** Let every callback already queued run (no time passes on any clock). */
export const drainEvents = () => new Promise<void>(resolve => setImmediate(resolve));

/** The fake API's X-Request-ID when a request has no traceparent. */
export const STUB_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
export const TOKEN = 'eyJ0eXAi.SECRET-acceptance-token.value-9f3c';
/** HAR-67: the acceptance peer's token, a second caller who owns nothing. */
export const PEER_TOKEN = 'eyJ0eXAi.SECRET-peer-token.value-41b7';

export const SIM_DEVICE = 'meatgeek-dev-simulated-smoker';
/** The body `timestamp` the fake simdevice reports and the stub serves. */
export const SIM_TIMESTAMP = '2026-11-19T16:47:33.120Z';
/** Readings the stub's history holds for the simulated device before the sent one. */
export const OLDER_READINGS = [
  '2026-11-19T16:40:00.000Z',
  '2026-11-19T16:41:00.000Z',
  '2026-11-19T16:42:00.000Z',
];
const SIM_HISTORY_PAGE = 2;
/** HAR-75: the fake simdevice stamps top-up readings from here, 50 ms apart:
 *  after every other reading the stub serves, as live top-ups are the newest. */
export const TOPUP_EPOCH = Date.UTC(2026, 10, 20);

/** HAR-84: the second standing device. */
export const CHART_DEVICE = `${SIM_DEVICE}-chart`;
/** The chart device's inputs: its id and a state dir of its own (HAR-146). */
export const chartEnv = (): Record<string, string> => ({
  ACCEPTANCE_CHART_DEVICE_ID: CHART_DEVICE,
  ACCEPTANCE_CHART_STATE_DIR: standingStateDir(CHART_DEVICE),
});
/** HAR-87: the standing chart cook an earlier run started. */
export const STANDING_CHART_COOK_ID = '6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b';
export const STANDING_CHART_START = '2026-11-01T06:00:07.250Z';
/** #348: when the default chart cook was stopped: 12 h and 2 min after it started. */
export const STANDING_CHART_END = '2026-11-01T18:02:07.250Z';

export type FakeMode = 'ok' | 'exit1' | 'topup-exit1' | 'hang';

export type CookRoute = 'GET /cooks' | 'POST /cooks' | 'POST /cooks/{cookId}/stop';
/** HAR-75: kept out of CookRoute, whose failure tests follow the cook through
 *  every group that starts one. */
export type CookItemRoute = 'GET /cooks/{cookId}';
/** HAR-86: the cook chart. */
export type CookChartRoute = 'GET /cooks/{cookId}/chart';
export type DeviceRoute =
  | 'GET /devices'
  | 'POST /devices/claim'
  | 'GET /devices/{id}'
  | 'PATCH /devices/{id}'
  | 'DELETE /devices/{id}';
export type TemperatureRoute = 'GET /temperatures/current/{deviceId}' | 'GET /temperatures/history';
export type UserRoute = 'PUT /users/me' | 'GET /users/me';
export type RecipeRoute =
  | 'GET /recipes'
  | 'POST /recipes'
  | 'GET /recipes/{id}'
  | 'PATCH /recipes/{id}'
  | 'DELETE /recipes/{id}';
export type SignalRRoute = 'POST /negotiate';
export type StubRoute =
  | CookRoute
  | CookItemRoute
  | CookChartRoute
  | DeviceRoute
  | TemperatureRoute
  | UserRoute
  | RecipeRoute
  | SignalRRoute;

/** HAR-57: the client access token the stub's POST /negotiate hands out. */
export const SIGNALR_CLIENT_TOKEN = 'stub-signalr-client-token-7d1e';
/** HAR-67: the client access token negotiate hands the peer. */
export const PEER_SIGNALR_CLIENT_TOKEN = 'stub-signalr-peer-token-3a90';
/** HAR-68: the body `timestamp` of the reading a fake `simdevice --twin --count 1` sends. */
export const TWIN_TIMESTAMP = '2026-11-19T16:45:12.340Z';
/** The second reading of a fake `simdevice --twin --count 2 --interval 2s`. */
export const TWIN_SECOND_TIMESTAMP = '2026-11-19T16:45:14.340Z';
/** HAR-152: the apply lag the fake `simdevice --twin` reports for a cook start. */
export const TWIN_APPLY_LAG_MS = 840;
/** HAR-68: the fixed reason the stub's 503 DEVICE_TWIN_UPDATE_FAILED carries. */
export const TWIN_FAILURE_REASON = 'iothub_patch_twin_status_500';
/** HAR-67: the active cook an earlier run left on the simulated device. */
export const STALE_COOK_ID = '0b7c1d52-9e1f-4c3a-8d2e-5f6a7b8c9d0e';
/** The SignalR JSON protocol's record separator. */
const RS = '\u001e';

export interface StubOptions {
  /**
   * HAR-143: how the fake hub publishes a device's last activity, which it
   * records when the device registers or sends. `never`: `lastActivityAt`
   * stays null. `offsetMs`: the recorded time is moved by this much
   * (negative: the hub's clock is behind).
   */
  readonly lastActivity?: {
    readonly never?: boolean;
    readonly offsetMs?: number;
  };
  /** #297: answer the two device GETs with this `liveness` instead. */
  readonly liveness?: unknown;
  /** Answer this route with this status (and an RU header) instead. */
  readonly failRoute?: { readonly route: StubRoute; readonly status: number };
  /** Answer this route normally but without the RU header. */
  readonly omitChargeOn?: StubRoute;
  /** Answer every GET /temperatures/current with a 404 carrying this code. */
  readonly temperatureErrorCode?: string;
  /** Answer GET /temperatures/history for an owned device (not the simulated
   *  one) with this body instead of the empty first page. */
  readonly emptyHistoryBody?: unknown;
  /** HAR-75: GET /temperatures/history ignores `offset` instead of a 400. */
  readonly historyAcceptsOffset?: boolean;
  /** HAR-75: GET /cooks/{cookId} serves the cook to the peer too (a broken
   *  partition), or serves the device lock as if it were a cook. */
  readonly cookItemFault?: 'peer-reads' | 'lock-reads';
  /** HAR-86: GET /cooks/{cookId}/chart serves the chart to the peer too, or
   *  answers with a body CookChart does not allow. */
  readonly chartFault?: 'peer-reads' | 'bad-body';
  /** HAR-75: the RU the last page of a walk of the simulated device's volume
   *  reports, instead of the route's usual charge. */
  readonly simDeepPageCharge?: string;
  /** #688: the RU GET /temperatures/history?cookId= reports, instead of the
   *  route's usual charge. */
  readonly historyCookIdCharge?: string;
  /** #718: the RU GET /temperatures/history reports for the Cook's window
   *  asked by `startTime`/`endTime` without `cookId`, instead of the route's
   *  usual charge. */
  readonly historyWindowCharge?: string;
  /** #718: that window page leaves out its last Reading (`short`), or holds
   *  every Reading but reports `hasMore` with a token (`more`). */
  readonly historyWindowFault?: 'short' | 'more';
  /** #688: GET /temperatures/history?cookId= selects the Readings by their
   *  `cookId` tag (the pre-#588 behaviour), by time with no `endTime`, or
   *  with a Reading of another sender's in the window, or only the window's
   *  first Reading. */
  readonly historyCookIdFault?: 'by-tag' | 'open-ended' | 'foreign-reading' | 'truncated';
  /** Echo the caller's Authorization header back in bodies and headers. */
  readonly echoAuthorization?: boolean;
  /** Start cooks on any device, registered or not (the pre-HAR-26 behaviour). */
  readonly allowAnyDevice?: boolean;
  /** The simulated device's current reading is the sent one from this poll on
   *  (1-based). Earlier polls answer 404 NO_READINGS, then an older reading. */
  readonly simVisibleFromPoll?: number;
  /** The sent reading never reaches the simulated device's current or history. */
  readonly simNeverRouted?: boolean;
  /** The body `timestamp` the stub serves for the sent reading, when it is
   *  spelled differently from the one the fake simdevice prints. */
  readonly simServedTimestamp?: string;
  /** The simulated device is held by someone else: the owner does not hold
   *  it (GET 404), and a claim is refused (403 CLAIM_REFUSED). */
  readonly simOwnedByOther?: boolean;
  /** HAR-45: readings the simulated device's volume starts with. Default
   *  `VOLUME.target`, so no top-up is needed. */
  readonly simVolume?: number;
  /** HAR-45: how many top-up readings become readable per poll of the
   *  simulated device's current reading. Default all of them at the next poll. */
  readonly simDrainPerPoll?: number;
  /** HAR-45: top-up readings never become readable. */
  readonly simTopupNeverRouted?: boolean;
  /** HAR-57: the stub's SignalR endpoint refuses the client token (401). */
  readonly signalRRejectsToken?: boolean;
  /** HAR-59: POST /negotiate answers 503 SIGNALR_UNAVAILABLE with this `reason`. */
  readonly negotiateUnavailableReason?: string;
  /** HAR-81: POST /negotiate reports this request charge (by default none, as
   *  the API does since it stopped reading devices). */
  readonly negotiateCharge?: string;
  /** HAR-63: what the stub pushes on target `temperature` to each open SignalR
   *  connection after a `--count 1` send. It always pushes a replayed older
   *  reading of the simulated device and the sent timestamp for another device
   *  first; then `deliver` (default) the sent reading, `never` nothing,
   *  `extra-field` the sent reading with an `iothub_name`, `no-enqueued` the
   *  sent reading without `enqueuedTimeUtc`, `wrong-type` (HAR-77) the sent
   *  reading with a string `smokerTemp`. */
  readonly livePush?: 'deliver' | 'never' | 'extra-field' | 'no-enqueued' | 'wrong-type';
  /** HAR-67: also push this target to the peer's connections, as a broken
   *  group or user scoping would. By default the peer gets nothing. */
  readonly peerLeak?: 'temperature' | 'cook_started';
  /** HAR-67: the simulated device already has an active cook (an earlier run's). */
  readonly simActiveCook?: boolean;
  /** HAR-68: the twin proof's POST /cooks (X-Request-ID acceptance-twin-…)
   *  saves the cook but answers 503 DEVICE_TWIN_UPDATE_FAILED, as the API does
   *  when the twin PATCH fails. */
  readonly twinUpdateFails?: boolean;
  /** HAR-68: what the fake `simdevice --twin` prints wrong: `desired-cook`, a
   *  desired activeCookId that is not the active cook; `reported-version`, a
   *  reported appliedDesiredVersion one behind desired.$version. */
  readonly twinFault?: 'desired-cook' | 'reported-version' | 'no-apply-lag' | 'negative-apply-lag';
  /** #1024: the standing simulated device's stored
   *  `configuration.temperatureUnit`, which its claim wrote to its twin. Default none
   *  stored, and the twin says `fahrenheit` (the API's unit for it). */
  readonly simUnit?: TemperatureUnit;
  /** #1024: how the Device's unit fails to reach the controller.
   *  `twin-skipped`: PATCH /devices/{id} stores the unit but never writes it
   *  to the twin. `not-passed-on`: the fake `simdevice --device-url` prints
   *  the unit line without telling the controller. `controller-wrong`: it
   *  tells the controller the other unit. `patch-fails`: every PATCH of the
   *  simulated device's configuration is a 500 after the first. */
  readonly unitFault?: 'twin-skipped' | 'not-passed-on' | 'controller-wrong' | 'patch-fails';
  /** The Milestone rule (#294): after `simdevice --twin --count 2`, each
   *  pending Milestone of the cook's Cuts under the simulated readings is
   *  reached at the second reading. `never`: nothing is recorded;
   *  `first-reading`: recorded at the first reading. */
  readonly milestoneFault?: 'never' | 'first-reading';
  /** #244: the alert of a reach. Default: Apple answers the made-up phone
   *  token BadDeviceToken and the API deletes it. `kept`: the token is never
   *  deleted (the alert never reached Apple). */
  readonly alertFault?: 'kept';
  /** #362: POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge.
   *  `no-smoker-target`: the Milestone is acknowledged but its Smoker Target
   *  is not applied; `still-reached`: 200 with the Milestone left reached. */
  readonly acknowledgeFault?: 'no-smoker-target' | 'still-reached';
  /** #370: the Smoker Ready rule after `simdevice --twin --count 2 --smoker
   *  <°F>`. By default, Smoker Ready of a cook whose current Smoker Target is
   *  within its Smoker Range of the readings' Smoker Probe is ready at the
   *  second reading. `never`: nothing is recorded; `first-reading`: recorded
   *  at the first reading; `old-target`: the rule judges the readings against
   *  the cook's first Smoker Target, not its current one. */
  readonly smokerReadyFault?: 'never' | 'first-reading' | 'old-target';
  /** #370: PUT /cooks/{cookId}/smoker-target and smoker-range misbehave.
   *  `history-replaced`: a new Smoker Target replaces the history instead of
   *  joining it; `range-ignored`: the range answers 200 unchanged;
   *  `range-refused` / `target-refused`: that route answers 409
   *  COOK_NOT_ACTIVE on an active cook. */
  readonly smokerEditFault?:
    | 'history-replaced'
    | 'range-ignored'
    | 'range-refused'
    | 'target-refused';
  /** #296: the Smoker out of Range rule after `simdevice --twin --count N
   *  --interval 30s --smoker <°F>`. By default, readings outside the current
   *  Smoker Target ± Smoker Range spanning 2 minutes raise an Alarm at the
   *  reading that makes it 2 minutes, and two readings back inside clear it at
   *  the second. `never`: no Alarm is raised; `last-reading`: it is raised at
   *  the last reading; `not-cleared`: it never clears. */
  readonly alarmFault?: 'never' | 'last-reading' | 'not-cleared';
  /** #883: the notification-rules group's stamped runs (`simdevice --twin
   *  --start <t> --step <n>s --smoker <°F>`) and the Alarm timer. By default
   *  the stub applies the Smoker Ready rule (two Readings inside in a row) and
   *  the Smoker out of Range rule (2 minutes outside, only while ready) to the
   *  stamped Readings, and each Notification deletes the made-up token; the
   *  Alarm timer, run on each `GET /users/me/push-tokens`, notifies an open,
   *  unacknowledged Alarm when raised and every 2 minutes of the fake clock.
   *  `ready-after-dip`: Smoker Ready notifies again when the Smoker comes back
   *  after a dip; `warm-up-alarm`: the Alarm rule runs while warming up;
   *  `no-repeat`: the Alarm notifies once; `early-repeat`: it repeats every
   *  30 s; `repeat-after-ack`: an acknowledged Alarm keeps repeating;
   *  `ready-silent`: no Smoker Ready sends a Notification;
   *  `raised-ready-silent`: only the first Smoker Ready does; `alarm-silent`:
   *  no Alarm Notification is sent. */
  readonly notificationFault?:
    | 'ready-silent'
    | 'raised-ready-silent'
    | 'alarm-silent'
    | 'ready-after-dip'
    | 'warm-up-alarm'
    | 'no-repeat'
    | 'early-repeat'
    | 'repeat-after-ack';
  /** #296: POST /cooks/{cookId}/alarms/{alarmId}/acknowledge answers 200
   *  without acknowledging (`ignored`), or 404 NOT_FOUND (`refused`). */
  readonly alarmAcknowledgeFault?: 'ignored' | 'refused';
  /** #298: the Food Probe Lost rule after `simdevice --twin --count 2
   *  --interval 30s [--no-food N]` on a cook with a Cut on Food Port N. By
   *  default, two readings without the Port raise an Alarm at the second, and
   *  two with it clear it at the second. `never`: no Alarm is raised;
   *  `first-reading`: it is raised at the first; `not-cleared`: it never clears;
   *  `cleared-first`: it clears at the first reading back, not the second. */
  readonly foodProbeFault?: 'never' | 'first-reading' | 'not-cleared' | 'cleared-first';
  /** #297: the Device Silent rule after the device-silent group's `simdevice
   *  --twin --count 1 --interval 2s`. By default, `GET /cooks/{cookId}` shows a
   *  Device Silent Alarm raised at the stub's clock once
   *  {@link STUB_DEVICE_SILENT_AFTER_MS} has passed since that run, and the next
   *  such run clears it at the stub's clock. `never`: no Alarm is raised;
   *  `not-cleared`: it never clears; `early`: it is raised 1 minute after the
   *  reading; `cleared-early`: it is cleared a second before it was raised. */
  readonly deviceSilentFault?: 'never' | 'not-cleared' | 'early' | 'cleared-early';
  /** #686: how X-Request-ID follows an inbound `traceparent`. By default it is
   *  the traceparent's trace id, else {@link STUB_TRACE_ID}. `ignored`: always
   *  STUB_TRACE_ID; `unsampled-ignored`: a traceparent with flags `00` is
   *  ignored; `reused`: a request without one gets the last trace id sent;
   *  `invocation-id`: a request without one gets the invocation id, as before
   *  #577. */
  readonly traceparentFault?: 'ignored' | 'unsampled-ignored' | 'reused' | 'invocation-id';
  /** HAR-77: answer this route without the X-Request-ID header. */
  readonly omitRequestIdOn?: StubRoute;
  /** HAR-77: rewrite the body of this route's 2xx answer. */
  readonly alterBody?: { readonly route: StubRoute; readonly alter: (body: unknown) => unknown };
  /** HAR-77: answer a request without a token with this JSON body (the
   *  handler's 401) instead of Easy Auth's empty one. */
  readonly unauthenticatedBody?: unknown;
  /** HAR-77: answer this many of the SignalR client's `POST /client/negotiate`
   *  calls with 429, as the Free_F1 service did live (`Infinity`: all). */
  readonly signalRThrottle?: number;
  /** HAR-87: the chart device's state when the run starts. `completed`
   *  (default, #348): registered, with a cook stopped 12 h 2 min after it
   *  started whose chart covers its readings. `covered`: the same cook still
   *  active, long past its 12 h. `fresh`: an active, covered cook started 5 min
   *  before the run, inside its (self-test) 10 min span. `short`: one completed
   *  cook that ran only 1 min. `uncovered`: an active cook long past its 12 h,
   *  with no readings. `none`: not registered and no cook, as before the first
   *  run. */
  readonly chartCook?: 'completed' | 'covered' | 'fresh' | 'short' | 'uncovered' | 'none';
  /** HAR-87: the RU the chart device's chart reports (default the route's). */
  readonly chartCharge?: string;
  /** HAR-87: after a chart top-up, the chart is covered from this chart read
   *  on (1-based, default 2). */
  readonly chartCoveredFromRead?: number;
  /** HAR-87: a chart top-up is never rolled up. */
  readonly chartTopupNeverRolledUp?: boolean;
  /** HAR-85: device ids already registered to the owner when the run starts,
   *  as earlier runs left them. */
  readonly devicesAtStart?: readonly string[];
  /** HAR-136: device ids (of `devicesAtStart`) with an owner's cook still
   *  active on them, as a run killed mid-cook leaves them. */
  readonly activeCookAtStartOn?: readonly string[];
  /** #345: GET /cooks answers pages of this many cooks (default: one page). */
  readonly cooksPageSize?: number;
  /** HAR-85: DELETE /devices/{id} misbehaves: `peer-deletes` lets the peer
   *  delete the owner's device (204); `keeps` answers the owner 204 but keeps
   *  the device. */
  readonly deviceDeleteFault?: 'peer-deletes' | 'keeps';
  /** HAR-142: a release does not cut the old owner off: a reading from a
   *  device nobody holds is still pushed to the user who last held it. */
  readonly releaseLeaks?: boolean;
  /** HAR-142: revoke-device.sh changes nothing, so the revoked device still
   *  registers and sends. */
  readonly revokeIgnored?: boolean;
  /** HAR-142: a fresh device's reading reaches the hub but is never pushed to
   *  SignalR, for the release proof's released device (`release`) or its
   *  control device (`control`). */
  readonly freshPushDropped?: 'release' | 'control';
  /** HAR-142: the revoked device's send is neither refused nor accepted: its
   *  simdevice never exits. */
  readonly revokedSendHangs?: boolean;
  /** HAR-142: a refusal for an id that was never enrolled says so, an
   *  oracle: `DEVICE_NOT_FOUND` instead of `CLAIM_REFUSED`. */
  readonly claimOracle?: boolean;
  /** HAR-120: the reading a `simdevice --twin --count 1` sends never reaches
   *  the simulated device's current reading. */
  readonly twinReadingNeverRouted?: boolean;
  /** HAR-120: never answer this route (until the stub closes), so the runner's
   *  per-request limit is what ends the request. */
  readonly holdRoute?: StubRoute;
}

interface StubCook {
  id: string;
  userId: string;
  deviceId: string;
  name: string;
  status: string;
  startTime: string;
  endTime?: string;
  notes?: string;
  smokerTarget?: number;
  /** #370: the Smoker Target history, Smoker Range and Smoker Ready, as toCook returns them. */
  smokerTargets: Array<{ temperature: number; setAt: string }>;
  smokerRange: number;
  smokerReady: { state: 'pending' } | { state: 'ready'; readyAt: string; temperature: number };
  /** #296: the cook's Alarms, as toCook returns them. */
  alarms?: StubAlarm[];
  cuts?: StubCut[];
}

interface StubAlarm {
  id: string;
  kind: 'smokerOutOfRange' | 'foodProbeLost' | 'deviceSilent';
  raisedAt: string;
  temperature?: number;
  /** #298: foodProbeLost only. */
  foodPort?: number;
  cutId?: string;
  acknowledgedAt?: string;
  clearedAt?: string;
}

/** #296: the fake simdevice's `--interval 30s` readings are stamped from here,
 *  30 s apart, after the Smoker Ready readings. */
const ALARM_READINGS_FROM = Date.parse('2026-11-19T16:46:00.000Z');
/** #298: those on a cook with Cuts (the milestone-reached group) from here. */
const FOOD_ALARM_READINGS_FROM = Date.parse('2026-11-19T17:16:00.000Z');

/** ±°F: the Owner's default Smoker Range in the stub. Wide (as an Owner may
 *  set it, up to 200), so a proof that relies on a narrower range must set it. */
export const STUB_DEFAULT_SMOKER_RANGE = 100;

/** #297: the device-silent group's simdevice run, which the stub's Device
 *  Silent rule hears. */
const DEVICE_SILENT_RUN = '--twin --count 1 --interval 2s --timeout 60s';
/** #297: a Live window at the default 30 s reading interval (90 s) plus the
 *  rule's 2 minutes: how long after that run the stub raises the Alarm. */
export const STUB_DEVICE_SILENT_AFTER_MS = 90_000 + 120_000;

/** #370: a cook started without a Smoker Target, as toCook returns it. */
const noSmokerTarget = (): Pick<StubCook, 'smokerTargets' | 'smokerRange' | 'smokerReady'> => ({
  smokerTargets: [],
  smokerRange: STUB_DEFAULT_SMOKER_RANGE,
  smokerReady: { state: 'pending' },
});

/** #370: the Owner sets the cook's Smoker Target (active-cook.ts
 *  smokerTargetChange): the value joins the history at the server's clock and
 *  makes Smoker Ready pending again. The value already current changes nothing. */
function setStubSmokerTarget(
  cook: StubCook,
  temperature: number,
  at: string,
  fault?: StubOptions['smokerEditFault']
): void {
  if (cook.smokerTarget === temperature) return;
  const entry = { temperature, setAt: at };
  cook.smokerTargets = fault === 'history-replaced' ? [entry] : [...cook.smokerTargets, entry];
  cook.smokerTarget = temperature;
  cook.smokerReady = { state: 'pending' };
}

/** #362: a Cut as the Cook schema returns it. */
interface StubCut {
  id: string;
  name: string;
  meatType: string;
  weight?: number;
  foodPort: number;
  milestones: Array<{
    id: string;
    temperature: number;
    action: string;
    smokerTarget?: number;
    state: 'pending' | 'reached' | 'acknowledged';
    reachedAt?: string;
    acknowledgedAt?: string;
  }>;
}

/** HAR-142: the userIds the stub stores for the owner and the peer. */
const STUB_OWNER_USER = 'stub-tenant:stub-user';
const STUB_PEER_USER = 'stub-tenant:stub-peer';

interface StubDevice {
  id: string;
  userId: string;
  name: string;
  model: string;
  location?: string;
  isActive: boolean;
  /** HAR-140: set on a device claimed through POST /devices/claim. */
  claimedAt?: string;
  /** #1024: the stored configuration, merged field by field by a PATCH. */
  configuration?: Partial<DeviceConfiguration>;
}

export interface Stub {
  readonly baseUrl: string;
  /** HAR-57: requests the SignalR client made to the stub's `/client/` endpoint. */
  readonly signalRRequests: Array<{ method: string; path: string; authorization?: string }>;
  readonly requests: Array<{
    method: string;
    path: string;
    authorization?: string;
    /** HAR-68: the request's X-Request-ID header, when it sent one. */
    requestId?: string;
    /** #686: the request's traceparent header, when it sent one. */
    traceparent?: string;
  }>;
  /** HAR-68: the arguments of each `simdevice --twin` run the fake reported. */
  readonly twinRuns: string[][];
  /** #1024: the simulated device's stored `configuration.temperatureUnit`. */
  readonly simUnit: () => TemperatureUnit | undefined;
  /** HAR-45: the arguments of each top-up the fake simdevice reported. */
  readonly topups: string[][];
  /** HAR-63: how many SignalR connections each `--count 1` send was pushed to. */
  readonly livePushes: number[];
  /** HAR-67: each cook event pushed, with how many connections it went to. */
  readonly cookPushes: Array<{ target: string; cookId: string; connections: number }>;
  /** HAR-67: the simulated device's cooks. */
  readonly simCooks: () => Array<{ id: string; status: string }>;
  /** #718: a stopped cook's `startTime` and `endTime`. */
  readonly cookWindow: (id: string) => { startTime: string; endTime: string };
  /** #296: the Alarms of the simulated device's cooks, in start order. */
  readonly simAlarms: () => StubAlarm[][];
  /** #244: the ids of the owner's registered phones. */
  readonly phoneIds: () => string[];
  /** HAR-75: the volume after each poll of the simulated device's current
   *  reading while a top-up is being routed. */
  readonly drainTotals: number[];
  /** HAR-87: the arguments of each chart top-up the fake simdevice reported. */
  readonly chartTopups: string[][];
  /** HAR-87: the chart device's cooks. */
  readonly chartCooks: () => Array<{
    id: string;
    status: string;
    startTime: string;
    endTime?: string;
  }>;
  /** HAR-87: whether the chart device is registered. */
  readonly chartRegistered: () => boolean;
  /** #345: the device of every cook still active, sorted. */
  readonly activeCookDevices: () => string[];
  /** HAR-85: the ids of the devices registered now, sorted. */
  readonly deviceIds: () => string[];
  /** HAR-140: each fake device-script run, in order. */
  readonly scriptRuns: Array<{ script: string; args: string[] }>;
  /** HAR-140: the fresh devices with a fake DPS enrollment or hub identity
   *  now, sorted. */
  readonly enrolledIds: () => string[];
  /** HAR-140: every claim code the stub has minted, so a test can check none
   *  reached the output. */
  readonly mintedCodes: string[];
  /** HAR-142: each `simdevice --count 1` a fresh device sent (or tried to),
   *  with the user it was pushed to, if any. */
  /** HAR-142: the revoked device's send never exits, so fresh devices'
   *  sends run as real children, which the runner's kill can end. */
  readonly revokedSendHangs: boolean;
  readonly freshSends: Array<{
    deviceId: string;
    pushedTo?: 'owner' | 'peer';
    refused?: boolean;
    dropped?: boolean;
    hung?: boolean;
  }>;
  /** HAR-142: the fresh devices revoked now, sorted. */
  readonly revokedIds: () => string[];
  /** HAR-120: the fake time at each `simdevice --count 1` report, which the
   *  fake prints as that reading's `sentAt`. */
  readonly sendTimes: number[];
  /** HAR-120: resolves once the stub has nothing outstanding: every API
   *  request it was sent is answered (a `holdRoute` request aside), and every
   *  open SignalR connection has taken all that was pushed to it and is
   *  polling again, so its client has dispatched those messages. Wired to the
   *  fake clock's `settle`. */
  settled(): Promise<void>;
  /** HAR-120: resolves once a request to `holdRoute` has arrived. */
  whenHeld(): Promise<void>;
  /** #688: a history cookId run was started: GET /temperatures/current of the
   *  simulated device waits until it reports, or until `ended` resolves. */
  holdCurrentUntilReported(ended: Promise<unknown>): void;
  /** #688: every reading the history cookId runs sent, in order. */
  readonly windowReadings: Array<{ timestamp: string; cookId?: string }>;
  /** HAR-142: resolves once the stub has answered a revoked device's send
   *  with "hang" (`revokedSendHangs`), so no request of it is still open. */
  whenSendHung(): Promise<void>;
  close(): Promise<void>;
}

/** #688: the history cookId group's two runs, as the runner hands them over. */
const WINDOW_UNTAGGED_ARGS = `--count ${WINDOW.untaggedCount} --interval 1s`;
const WINDOW_TAGGED_ARGS = `--twin --count ${WINDOW.taggedCount} --interval 1s --timeout 60s`;
/** #688: how far the fake time moves between the Cook's start and its stop. */
const WINDOW_COOK_RUN_MS = 50_000;

export const simReading = (timestamp: string) => ({
  deviceId: SIM_DEVICE,
  timestamp,
  smokerTemp: 225.4,
  food1Temp: 151.2,
  food2Temp: 149.8,
});

/** The charge each route reports. `POST /negotiate` reads no Cosmos since
 *  HAR-81, so it reports none. */
export const RU: Record<Exclude<StubRoute, SignalRRoute>, string> = {
  'GET /cooks': '2.83',
  'POST /cooks': '11.43',
  'POST /cooks/{cookId}/stop': '20.1',
  'GET /cooks/{cookId}': '1.17',
  'GET /cooks/{cookId}/chart': '3.94',
  'GET /devices': '3.11',
  'POST /devices/claim': '12.64',
  'GET /devices/{id}': '1',
  'PATCH /devices/{id}': '11.9',
  'DELETE /devices/{id}': '9.71',
  'GET /temperatures/current/{deviceId}': '3.86',
  'GET /temperatures/history': '7.71',
  'PUT /users/me': '14.21',
  'GET /users/me': '3.62',
  'GET /recipes': '2.94',
  'POST /recipes': '10.67',
  'GET /recipes/{id}': '1.02',
  'PATCH /recipes/{id}': '12.38',
  'DELETE /recipes/{id}': '10.29',
};

/** What a route's charge header carries, or `undefined` for none. */
function chargeOf(route: StubRoute): string | undefined {
  return route === 'POST /negotiate' ? undefined : RU[route];
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

/** An in-process imitation of the deployed cooks, devices, recipes, temperatures and users routes under `/api`. */
export async function startStub(options: StubOptions = {}): Promise<Stub> {
  const cooks: StubCook[] = [];
  const devices = new Map<string, StubDevice>();
  /** #244: the owner's registered phones, token id → registeredAt. */
  const phones = new Map<string, string>();
  /** #883: per cook of a stamped run, the Smoker Ready run of Readings
   *  inside, the excursion's first Reading time, whether the Smoker left
   *  the range since it was ready, and how many times it became ready. */
  const stamped = new Map<
    string,
    { inside: number; outsideFrom?: number; dipped: boolean; readies: number }
  >();
  /** #883: per Alarm of a stamped run, when the stub's timer last notified it. */
  const alarmNotifiedAt = new Map<string, number>();
  /** #883: the Alarm timer (alarm-notifications.ts) over the stamped runs' cooks. */
  const alarmTimer = () => {
    const repeatMs = options.notificationFault === 'early-repeat' ? 30_000 : 120_000;
    for (const cook of cooks) {
      if (cook.status !== 'active' || !stamped.has(cook.id)) continue;
      deviceSilentTimer(cook);
      for (const alarm of cook.alarms ?? []) {
        if (alarm.clearedAt !== undefined || options.notificationFault === 'alarm-silent') continue;
        if (alarm.acknowledgedAt !== undefined && options.notificationFault !== 'repeat-after-ack')
          continue;
        const last = alarmNotifiedAt.get(alarm.id);
        const due =
          last === undefined ||
          (options.notificationFault !== 'no-repeat' && fakeClock.now() - last >= repeatMs);
        if (due) {
          alarmNotifiedAt.set(alarm.id, fakeClock.now());
          phones.delete(MADE_UP_PHONE_TOKEN_ID);
        }
      }
    }
  };
  for (const id of options.devicesAtStart ?? []) {
    devices.set(id, {
      id,
      userId: 'stub-tenant:stub-user',
      name: `Left by an earlier run: ${id}`,
      model: 'Acceptance Rig',
      isActive: true,
    });
  }
  // HAR-140: the owner holds the standing simulated device, as in dev, unless
  // someone else does; each run claims it again with its own code.
  devices.set(SIM_DEVICE, {
    id: SIM_DEVICE,
    userId: options.simOwnedByOther ? 'stub-tenant:someone-else' : 'stub-tenant:stub-user',
    name: 'Simulated smoker (acceptance)',
    model: 'simdevice',
    isActive: true,
    ...(options.simUnit ? { configuration: { temperatureUnit: options.simUnit } } : {}),
  });
  for (const deviceId of options.activeCookAtStartOn ?? []) {
    cooks.push({
      id: randomUUID(),
      userId: 'stub-tenant:stub-user',
      deviceId,
      name: `Left active by an earlier run on ${deviceId}`,
      status: 'active',
      startTime: '2026-11-18T09:00:00.000Z',
      ...noSmokerTarget(),
    });
  }
  // HAR-140: the fresh devices' fake DPS enrollments and hub identities, and
  // the claim code each one shows (minted when it registers, dropped when it
  // is released, as a release raises the claim generation).
  const enrolledIds = new Set<string>([SIM_DEVICE, CHART_DEVICE]);
  const hubIds = new Set<string>();
  // HAR-143: when the fake hub last heard from each device (fake time).
  const heardAt = new Map<string, number>();
  const withConnection = (device: StubDevice) => {
    const at = heardAt.get(device.id);
    const published = at !== undefined && !options.lastActivity?.never;
    return {
      ...device,
      connection: {
        state: published ? 'disconnected' : 'unknown',
        lastActivityAt: published
          ? new Date(at + (options.lastActivity?.offsetMs ?? 0)).toISOString()
          : null,
      },
      // #297, as GET /devices answers a device with no Reading since its
      // claim: Offline when the hub says disconnected, else "Status unknown"
      // (no state).
      liveness:
        'liveness' in options
          ? options.liveness
          : published
            ? { state: 'offline', latestReadingAt: null }
            : { latestReadingAt: null },
    };
  };
  const claimCodes = new Map<string, { code: string; consumedBy?: string }>();
  const mintedCodes: string[] = [];
  // HAR-142: revoked fresh devices (their enrollment and identity disabled),
  // who last held each device, and each fresh device's sends.
  const revokedIds = new Set<string>();
  const lastHolder = new Map<string, 'owner' | 'peer'>();
  const freshSends: Stub['freshSends'] = [];
  const scriptRuns: Array<{ script: string; args: string[] }> = [];
  const recipes = new Map<string, Record<string, unknown>>();
  // The acceptance identity's profile persists between runs, as it does in dev.
  let profile: Record<string, unknown> | undefined;
  const requests: Stub['requests'] = [];
  /** #686: the last trace id a request's traceparent carried. */
  let lastTraceId: string | undefined;
  // HAR-87: the chart device and its chart cook, as an earlier run left them.
  const chartCook = options.chartCook ?? 'completed';
  /** The `--start` of the chart readings that are rolled up, as epoch ms. */
  let chartCoveredFrom: number | undefined;
  /** Chart reads left before a pending top-up is rolled up. */
  let chartReadsToCover: number | undefined;
  let chartPendingFrom: number | undefined;
  const chartTopups: string[][] = [];
  if (chartCook !== 'none') {
    devices.set(CHART_DEVICE, {
      id: CHART_DEVICE,
      userId: 'stub-tenant:stub-user',
      name: 'Acceptance chart device',
      model: 'simdevice',
      location: 'CI',
      isActive: true,
    });
    const startTime =
      chartCook === 'fresh'
        ? new Date(FakeClock.EPOCH - 5 * 60_000).toISOString()
        : STANDING_CHART_START;
    const completed = chartCook === 'completed' || chartCook === 'short';
    cooks.push({
      id: STANDING_CHART_COOK_ID,
      userId: 'stub-tenant:stub-user',
      deviceId: CHART_DEVICE,
      name: 'acceptance standing chart cook',
      status: completed ? 'completed' : 'active',
      startTime,
      ...noSmokerTarget(),
      ...(chartCook === 'completed' ? { endTime: STANDING_CHART_END } : {}),
      ...(chartCook === 'short'
        ? { endTime: new Date(Date.parse(STANDING_CHART_START) + 60_000).toISOString() }
        : {}),
    });
    if (chartCook !== 'uncovered') {
      chartCoveredFrom = Date.parse(startTime);
    }
  }
  if (options.simActiveCook) {
    cooks.push({
      id: STALE_COOK_ID,
      userId: 'stub-tenant:stub-user',
      deviceId: SIM_DEVICE,
      name: 'Acceptance isolation (an earlier run)',
      status: 'active',
      startTime: '2026-11-18T10:00:00.000Z',
      ...noSmokerTarget(),
    });
  }
  /** HAR-68: the simulated device's twin. Start and stop sync desired to its
   *  active cook as the API does (HAR-66); a fake `simdevice --twin` applies
   *  desired to reported. */
  const twin = {
    desired: { activeCookId: null as string | null, correlationId: null as string | null },
    version: 1,
    reported: {
      activeCookId: null as string | null,
      correlationId: null as string | null,
      appliedDesiredVersion: null as number | null,
    },
  };
  const syncTwin = (correlationId: string) => {
    const active = cooks.find(c => c.deviceId === SIM_DEVICE && c.status === 'active');
    const target =
      active === undefined
        ? { activeCookId: null, correlationId: null }
        : active.id === twin.desired.activeCookId
          ? twin.desired
          : { activeCookId: active.id, correlationId };
    if (
      target.activeCookId !== twin.desired.activeCookId ||
      target.correlationId !== twin.desired.correlationId
    ) {
      twin.desired = { ...target };
      twin.version += 1;
    }
  };
  const twinRuns: string[][] = [];
  /** #1024: the twin's desired temperatureUnit, which a claim and a PATCH of
   *  the simulated device write (device-unit-step.ts). */
  let twinUnit: TemperatureUnit = options.simUnit ?? 'fahrenheit';
  let unitPatches = 0;
  /** HAR-68: the reading the last `simdevice --twin --count 1` sent, served as
   *  the simulated device's current reading until another send replaces it. */
  let twinReading: { timestamp: string; cookId: string | null } | undefined;
  let alarmReadingsAt = ALARM_READINGS_FROM;
  /** #297: cook id → the stub's clock when the device-silent group's run last
   *  sent it a reading. Only those cooks fall silent, so no other group's
   *  cook gets a Device Silent Alarm however long its fake time runs. */
  const deviceSilentHeard = new Map<string, number>();
  /** #297: stands in for the Device Silent timer (device-silent-alarms.ts),
   *  run on `GET /cooks/{cookId}` and, for #883's cooks, with the Alarm timer. */
  const deviceSilentTimer = (cook: StubCook) => {
    const heard = deviceSilentHeard.get(cook.id);
    if (
      heard !== undefined &&
      cook.status === 'active' &&
      fakeClock.now() - heard >= STUB_DEVICE_SILENT_AFTER_MS &&
      !cook.alarms?.some(a => a.clearedAt === undefined && a.kind === 'deviceSilent') &&
      options.deviceSilentFault !== 'never'
    ) {
      // `early`: 1 minute after the reading the fake simdevice stamps.
      const raisedAt = new Date(
        options.deviceSilentFault === 'early'
          ? Date.parse(TWIN_TIMESTAMP) + 60_000
          : fakeClock.now()
      ).toISOString();
      cook.alarms = [
        ...(cook.alarms ?? []),
        { id: `deviceSilent:${raisedAt}`, kind: 'deviceSilent', raisedAt },
      ];
    }
  };
  let foodAlarmReadingsAt = FOOD_ALARM_READINGS_FROM;
  let simPolls = 0;
  const simVisibleFromPoll = options.simVisibleFromPoll ?? 3;
  const simRouted = () => !options.simNeverRouted && simPolls >= simVisibleFromPoll;
  const simServed = options.simServedTimestamp ?? SIM_TIMESTAMP;
  const topups: string[][] = [];
  const drainTotals: number[] = [];
  let simStored = options.simVolume ?? VOLUME.target;
  let simPending = 0;
  /** HAR-75: the timestamp of the last reading the last top-up "sent". */
  let topupLast: string | undefined;
  /** #688: the history cookId runs' readings (the untagged run's, then the
   *  tagged one's), the newest one the current reading shows until another
   *  send replaces it, and the wait for a started run to report. */
  const windowReadings: Stub['windowReadings'] = [];
  let windowLatest: { timestamp: string; cookId?: string } | undefined;
  let windowRunPending: Promise<unknown> | undefined;
  let windowRunReported: (() => void) | undefined;
  const windowRunReport = () => {
    windowRunReported?.();
    windowRunReported = undefined;
    windowRunPending = undefined;
  };
  const signalRRequests: Stub['signalRRequests'] = [];
  // HAR-57: a minimal Azure SignalR client endpoint, long polling only. Per
  // connection token: messages queued for the client, the poll being held, and
  // whether the first (initialising) poll has been answered.
  const signalRConnections = new Map<
    string,
    {
      user: 'owner' | 'peer';
      outbox: string[];
      held?: ServerResponse;
      started: boolean;
      closed: boolean;
      /** The client dropped its held poll without the stub answering it (it
       *  is stopping); a new poll clears it. */
      gone?: boolean;
    }
  >();
  /** HAR-120: API requests received and not yet answered. */
  let apiInFlight = 0;
  const heldApi: ServerResponse[] = [];
  const heldWaiters: Array<() => void> = [];
  const hungWaiters: Array<() => void> = [];
  const sendTimes: number[] = [];
  const settleWaiters: Array<() => void> = [];
  const isSettled = () =>
    apiInFlight === 0 &&
    [...signalRConnections.values()].every(
      c => c.closed || c.gone || (c.outbox.length === 0 && (c.held !== undefined || !c.started))
    );
  /** Wake every `settled()` waiter if the stub is settled now. Called after
   *  each change to a connection or a request. */
  const checkSettled = () => {
    if (isSettled()) settleWaiters.splice(0).forEach(resolve => resolve());
  };
  const settled = () =>
    new Promise<void>(resolve => {
      settleWaiters.push(resolve);
      checkSettled();
    });
  const livePushes: number[] = [];
  const cookPushes: Stub['cookPushes'] = [];
  /** HAR-67: the open connections a message on `target` reaches: the owner's,
   *  plus the peer's when `peerLeak` names that target. */
  const recipients = (target: string) =>
    [...signalRConnections.values()].filter(
      c => c.started && !c.closed && (c.user === 'owner' || options.peerLeak === target)
    );
  /** HAR-67: what startCook / stopCook would send to the owner's userId. */
  const pushCookEvent = (target: 'cook_started' | 'cook_stopped', cook: StubCook) => {
    const { id, ...rest } = cook;
    const envelope = {
      type: target,
      timestamp: new Date(fakeClock.now()).toISOString(),
      messageId: randomUUID(),
      deviceId: cook.deviceId,
      userId: cook.userId,
      ...(target === 'cook_started' ? { cookId: id } : {}),
      correlation: { id: 'stub-invocation' },
      payload: { id, ...rest },
    };
    const open = recipients(target);
    cookPushes.push({ target, cookId: id, connections: open.length });
    const message = `${JSON.stringify({ type: 1, target, arguments: [envelope] })}${RS}`;
    for (const connection of open) {
      connection.outbox.push(message);
      flushPoll(connection);
    }
  };
  /** HAR-63: what broadcastTemperature would push to the simulated device's
   *  group, sent to every open connection of its owner. */
  const pushLiveReading = () => {
    const push = options.livePush ?? 'deliver';
    const invocation = (payload: unknown) =>
      `${JSON.stringify({ type: 1, target: 'temperature', arguments: [payload] })}${RS}`;
    const enqueuedTimeUtc = new Date(fakeClock.now()).toISOString();
    const sent: Record<string, unknown> = { ...simReading(simServed), enqueuedTimeUtc };
    if (push === 'extra-field') sent['iothub_name'] = 'stub-hub';
    if (push === 'no-enqueued') delete sent['enqueuedTimeUtc'];
    if (push === 'wrong-type') sent['smokerTemp'] = '225.4';
    const messages = [
      invocation({ ...simReading(OLDER_READINGS[0]), enqueuedTimeUtc }),
      invocation({ ...simReading(simServed), deviceId: 'someone-elses-device', enqueuedTimeUtc }),
      ...(push === 'never' ? [] : [invocation(sent)]),
    ];
    const open = recipients('temperature');
    livePushes.push(open.length);
    for (const connection of open) {
      connection.outbox.push(...messages);
      flushPoll(connection);
    }
  };
  const flushPoll = (connection: { outbox: string[]; held?: ServerResponse; closed: boolean }) => {
    const held = connection.held;
    if (held) {
      if (connection.outbox.length > 0) {
        connection.held = undefined;
        held.writeHead(200, { 'Content-Type': 'text/plain' });
        held.end(connection.outbox.splice(0).join(''));
      } else if (connection.closed) {
        connection.held = undefined;
        held.writeHead(204);
        held.end();
      }
    }
    checkSettled();
  };

  let throttled = 0;
  const server: Server = createServer((request, response: ServerResponse) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://stub');
      if (url.pathname.startsWith('/client/')) {
        // HAR-57: the SignalR client, dialling the url POST /negotiate returned.
        const authorization = request.headers['authorization'];
        signalRRequests.push({
          method: request.method ?? '',
          path: url.pathname + url.search,
          authorization,
        });
        const user =
          authorization === `Bearer ${SIGNALR_CLIENT_TOKEN}`
            ? 'owner'
            : authorization === `Bearer ${PEER_SIGNALR_CLIENT_TOKEN}`
              ? 'peer'
              : undefined;
        if (
          options.signalRRejectsToken ||
          !user ||
          url.searchParams.get('hub') !== 'temperatureHub'
        ) {
          response.writeHead(401);
          response.end();
          return;
        }
        if (request.method === 'POST' && url.pathname === '/client/negotiate') {
          if (throttled < (options.signalRThrottle ?? 0)) {
            throttled++;
            response.writeHead(429);
            response.end('Too many requests.');
            return;
          }
          const token = `conn-${signalRConnections.size + 1}`;
          signalRConnections.set(token, { user, outbox: [], started: false, closed: false });
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              negotiateVersion: 1,
              connectionId: token,
              connectionToken: token,
              availableTransports: [
                { transport: 'LongPolling', transferFormats: ['Text', 'Binary'] },
              ],
            })
          );
          return;
        }
        const connection = signalRConnections.get(url.searchParams.get('id') ?? '');
        if (url.pathname !== '/client/' || !connection || connection.user !== user) {
          response.writeHead(404);
          response.end();
          return;
        }
        if (request.method === 'GET') {
          if (!connection.started) {
            connection.started = true;
            response.writeHead(200);
            response.end();
            return;
          }
          // A poll is held until there is something to send, the connection
          // closes, the client polls again (the older poll gets an empty 200,
          // which makes a client re-poll) or the stub closes. No timer.
          connection.held?.writeHead(200).end();
          connection.held = response;
          connection.gone = false;
          request.on('close', () => {
            if (connection.held === response && !response.writableEnded) {
              connection.held = undefined;
              connection.gone = true;
              checkSettled();
            }
          });
          flushPoll(connection);
          return;
        }
        if (request.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk as Buffer);
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.includes('"protocol":"json"')) {
            connection.outbox.push(`{}${RS}`);
            flushPoll(connection);
          }
          response.writeHead(200);
          response.end();
          return;
        }
        if (request.method === 'DELETE') {
          connection.closed = true;
          flushPoll(connection);
          response.writeHead(202);
          response.end();
          return;
        }
        response.writeHead(405);
        response.end();
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/__simdevice/sent') {
        // HAR-45: the fake simdevice reporting a top-up. Not an API route. It
        // answers with the fake time, which the fake prints as `sentAt`.
        const { args } = (await readJson(request)) as { args: string[] };
        const now = fakeClock.now();
        windowLatest = undefined;
        if (args.join(' ') === WINDOW_UNTAGGED_ARGS) {
          // #688: untagged readings 1 s apart from 2 s before now; the Cook
          // starts at now, once the current reading shows the run sending.
          const count = WINDOW.untaggedCount;
          const timestamps = Array.from({ length: count }, (_, i) =>
            new Date(now - 2_000 + i * 1_000).toISOString()
          );
          windowReadings.push(...timestamps.map(timestamp => ({ timestamp })));
          windowLatest = { timestamp: new Date(now).toISOString() };
          windowRunReport();
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ now: new Date(now).toISOString(), timestamps }));
          return;
        }
        if (args.includes('--start')) {
          // HAR-87: a chart top-up, rolled up after a few chart reads.
          chartTopups.push(args);
          chartPendingFrom = Date.parse(args[args.indexOf('--start') + 1]);
          chartReadsToCover = options.chartCoveredFromRead ?? 2;
        } else if (args.join(' ') === '--count 1') {
          // HAR-63: the one reading; broadcastTemperature pushes it live, as
          // soon as the send is reported (before simdevice prints it).
          twinReading = undefined;
          sendTimes.push(now);
          pushLiveReading();
        } else {
          topups.push(args);
          const count = Number(args[args.indexOf('--count') + 1]);
          simPending += count;
          // The fake simdevice stamps its top-up readings from TOPUP_EPOCH, 50 ms apart.
          topupLast = new Date(TOPUP_EPOCH + (count - 1) * 50).toISOString();
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ now: new Date(now).toISOString() }));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/__scripts/run') {
        // HAR-140: a fake enrol-device.sh or delete-device.sh. Not an API route.
        const { script, args } = (await readJson(request)) as { script: string; args: string[] };
        scriptRuns.push({ script, args });
        const id = args[args.indexOf('--device-id') + 1];
        let line: string;
        if (script === 'enrol-device.sh') {
          line = enrolledIds.has(id) ? `unchanged ${id}` : `enrolled ${id}`;
          enrolledIds.add(id);
        } else if (script === 'revoke-device.sh') {
          // HAR-142: disables the enrollment and the hub identity.
          const already = revokedIds.has(id);
          if (!options.revokeIgnored) revokedIds.add(id);
          line = already ? `already revoked ${id}` : `revoked ${id}`;
        } else {
          const had = enrolledIds.has(id) || hubIds.has(id);
          enrolledIds.delete(id);
          hubIds.delete(id);
          claimCodes.delete(id);
          revokedIds.delete(id);
          line = had ? `deleted ${id}` : `already deleted ${id}`;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ line }));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/__simdevice/register') {
        // HAR-140: a fresh device registering through the fake DPS, which
        // needs its enrollment, and syncing its twin, which mints a claim
        // code when it shows none. Not an API route.
        const { deviceId } = (await readJson(request)) as { deviceId: string };
        if (!enrolledIds.has(deviceId) || revokedIds.has(deviceId)) {
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'not enrolled' }));
          return;
        }
        hubIds.add(deviceId);
        heardAt.set(deviceId, fakeClock.now());
        if (!claimCodes.has(deviceId)) {
          const code = `7K3M-9QXR-${String(1000 + mintedCodes.length)}`;
          mintedCodes.push(code);
          claimCodes.set(deviceId, { code });
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{}');
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/__simdevice/fresh-send') {
        // HAR-142: a fresh device's `simdevice --count 1`. The hub refuses a
        // revoked (or never registered) identity; otherwise broadcastTemperature
        // pushes the reading to the device's holder, read now, as the deployed
        // function reads the owner on every batch. Not an API route.
        const { deviceId } = (await readJson(request)) as { deviceId: string };
        if (options.revokedSendHangs && revokedIds.has(deviceId)) {
          freshSends.push({ deviceId, hung: true });
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ hang: true }), () =>
            hungWaiters.splice(0).forEach(resolve => resolve())
          );
          return;
        }
        if (!hubIds.has(deviceId) || revokedIds.has(deviceId)) {
          freshSends.push({ deviceId, refused: true });
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.end('{}');
          return;
        }
        const now = fakeClock.now();
        // Distinct per send, so each reading is its own timestamp.
        const timestamp = new Date(now + freshSends.length).toISOString();
        const owner = devices.get(deviceId)?.userId;
        const holder: 'owner' | 'peer' | undefined =
          owner === STUB_PEER_USER
            ? 'peer'
            : owner !== undefined
              ? 'owner'
              : options.releaseLeaks
                ? lastHolder.get(deviceId)
                : undefined;
        const dropped =
          options.freshPushDropped !== undefined &&
          deviceId.startsWith(`acceptance-${options.freshPushDropped}-`);
        freshSends.push({
          deviceId,
          ...(holder && !dropped ? { pushedTo: holder } : {}),
          ...(dropped ? { dropped: true } : {}),
        });
        if (holder && !dropped) {
          const payload = {
            deviceId,
            timestamp,
            smokerTemp: 225.4,
            food1Temp: 150,
            enqueuedTimeUtc: new Date(now).toISOString(),
          };
          const message = `${JSON.stringify({ type: 1, target: 'temperature', arguments: [payload] })}${RS}`;
          for (const connection of signalRConnections.values()) {
            if (connection.started && !connection.closed && connection.user === holder) {
              connection.outbox.push(message);
              flushPoll(connection);
            }
          }
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ now: new Date(now).toISOString(), timestamp }));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/__simdevice/claim-state') {
        // HAR-140: what `simdevice claim-code` prints for a fresh device.
        const deviceId = url.searchParams.get('deviceId') ?? '';
        const entry = claimCodes.get(deviceId);
        if (!entry) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify(
            entry.consumedBy
              ? { deviceId, state: 'claimed' }
              : {
                  deviceId,
                  state: 'unclaimed',
                  claimCode: entry.code,
                  expiresAt: new Date(fakeClock.now() + 86_400_000).toISOString(),
                }
          )
        );
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/__simdevice/twin') {
        // HAR-68: the fake simdevice reconnecting with --twin. Not an API route.
        const { args } = (await readJson(request)) as { args: string[] };
        twinRuns.push(args);
        windowLatest = undefined;
        const windowRun = args.join(' ') === WINDOW_TAGGED_ARGS;
        if (windowRun) {
          // #688: the Cook has been running since the untagged run; a 50 s
          // move (under the runner's 60 s request limit, which the held
          // current poll is on) gives it readings in [startTime, endTime).
          fakeClock.advance(WINDOW_COOK_RUN_MS);
        }
        twin.reported = {
          ...twin.desired,
          appliedDesiredVersion: twin.version,
        };
        const desired = {
          activeCookId:
            options.twinFault === 'desired-cook' ? randomUUID() : twin.desired.activeCookId,
          correlationId: twin.desired.correlationId,
          $version: twin.version,
        };
        const reported = {
          ...twin.reported,
          appliedDesiredVersion:
            options.twinFault === 'reported-version' ? twin.version - 1 : twin.version,
        };
        // HAR-152: simdevice starts with no cook, so its first sync measures
        // an apply lag (from desired.cookUpdatedAt) only when desired has one.
        const applyLagMs =
          twin.desired.activeCookId === null || options.twinFault === 'no-apply-lag'
            ? undefined
            : options.twinFault === 'negative-apply-lag'
              ? -40
              : TWIN_APPLY_LAG_MS;
        if (args.join(' ').includes('--count 1') && !options.twinReadingNeverRouted) {
          twinReading = { timestamp: TWIN_TIMESTAMP, cookId: reported.activeCookId };
        }
        // The Milestone rule on two readings tagged with the applied cook.
        const tagged = cooks.find(c => c.id === reported.activeCookId && c.status === 'active');
        // #296: an --interval 30s run is the smoker-ready group's excursion or
        // return; the stub stamps its readings and runs only the Alarm rule.
        const alarmRun = args.includes('30s') && !args.includes('--start');
        // #883: a --start/--step run is the notification-rules group's: the
        // stub stamps its readings and applies both Smoker rules to them.
        const notifyRun = args.includes('--start');
        // #297: the device-silent group's reading arrives: the Device is
        // heard, and an open Device Silent Alarm clears at its arrival. #883:
        // so does each notification-rules run, whose cook falls silent too.
        if (tagged && (args.join(' ') === DEVICE_SILENT_RUN || notifyRun)) {
          const arrivedAt = fakeClock.now();
          deviceSilentHeard.set(tagged.id, arrivedAt);
          const silent = tagged.alarms?.find(
            a => a.clearedAt === undefined && a.kind === 'deviceSilent'
          );
          if (silent && options.deviceSilentFault !== 'not-cleared') {
            silent.clearedAt = new Date(
              options.deviceSilentFault === 'cleared-early'
                ? Date.parse(silent.raisedAt) - 1_000
                : arrivedAt
            ).toISOString();
          }
        }
        if (
          args.join(' ').includes('--count 2') &&
          !alarmRun &&
          !notifyRun &&
          tagged &&
          options.milestoneFault !== 'never'
        ) {
          const reading = simReading(TWIN_SECOND_TIMESTAMP) as Record<string, unknown>;
          const reachedAt =
            options.milestoneFault === 'first-reading' ? TWIN_TIMESTAMP : TWIN_SECOND_TIMESTAMP;
          let anyReached = false;
          for (const cut of tagged.cuts ?? []) {
            const value = reading[`food${cut.foodPort}Temp`];
            for (const milestone of cut.milestones) {
              if (
                milestone.state === 'pending' &&
                typeof value === 'number' &&
                value >= milestone.temperature
              ) {
                milestone.state = 'reached';
                milestone.reachedAt = reachedAt;
                anyReached = true;
              }
            }
          }
          // #244: the reach's alert goes to Apple, which answers the made-up
          // token BadDeviceToken, and the API deletes it.
          if (anyReached && options.alertFault !== 'kept') {
            phones.delete(MADE_UP_PHONE_TOKEN_ID);
          }
        }
        // #370: the Smoker Ready rule (smoker-rule.ts) on two readings whose
        // Smoker Probe is `--smoker`'s value: both inside the current Smoker
        // Target ± Smoker Range, so ready at the second, once per Smoker Target.
        const smokerAt = args.indexOf('--smoker');
        const probe = smokerAt === -1 ? undefined : Number(args[smokerAt + 1]);
        const judged =
          options.smokerReadyFault === 'old-target'
            ? tagged?.smokerTargets[0]?.temperature
            : tagged?.smokerTarget;
        if (
          args.join(' ').includes('--count 2') &&
          !alarmRun &&
          !notifyRun &&
          tagged &&
          probe !== undefined &&
          judged !== undefined &&
          tagged.smokerReady.state === 'pending' &&
          Math.abs(probe - judged) <= tagged.smokerRange &&
          options.smokerReadyFault !== 'never'
        ) {
          tagged.smokerReady = {
            state: 'ready',
            readyAt:
              options.smokerReadyFault === 'first-reading' ? TWIN_TIMESTAMP : TWIN_SECOND_TIMESTAMP,
            temperature: probe,
          };
          // #368: the Smoker Ready Notification goes to Apple, which answers the
          // made-up token BadDeviceToken, and the API deletes it.
          if (options.alertFault !== 'kept') {
            phones.delete(MADE_UP_PHONE_TOKEN_ID);
          }
        }
        let timestamps: string[] | undefined;
        if (windowRun) {
          // #688: readings 1 s apart from now, tagged with the applied cook;
          // the proof stops the Cook once the current reading shows them.
          const now = fakeClock.now();
          const cookId = reported.activeCookId ?? undefined;
          timestamps = Array.from({ length: WINDOW.taggedCount }, (_, i) =>
            new Date(now + i * 1_000).toISOString()
          );
          windowReadings.push(
            ...timestamps.map(timestamp => ({ timestamp, ...(cookId ? { cookId } : {}) }))
          );
          windowLatest = {
            timestamp: timestamps[timestamps.length - 1],
            ...(cookId ? { cookId } : {}),
          };
          windowRunReport();
        } else if (notifyRun) {
          // #883: Smoker Ready (smoker-rule.ts) and Smoker out of Range
          // (alarm-rule.ts) on readings stamped --start + i × --step.
          const count = Number(args[args.indexOf('--count') + 1]);
          const start = Date.parse(args[args.indexOf('--start') + 1]);
          const stepMs = Number(args[args.indexOf('--step') + 1].replace(/s$/, '')) * 1000;
          timestamps = Array.from({ length: count }, (_, i) =>
            new Date(start + i * stepMs).toISOString()
          );
          if (tagged && probe !== undefined) {
            const state = stamped.get(tagged.id) ?? { inside: 0, dipped: false, readies: 0 };
            stamped.set(tagged.id, state);
            for (const timestamp of timestamps) {
              const at = Date.parse(timestamp);
              const inside =
                tagged.smokerTarget !== undefined &&
                Math.abs(probe - tagged.smokerTarget) <= tagged.smokerRange;
              if (tagged.smokerReady.state === 'pending') {
                state.inside = inside ? state.inside + 1 : 0;
                if (state.inside >= 2) {
                  tagged.smokerReady = { state: 'ready', readyAt: timestamp, temperature: probe };
                  state.inside = 0;
                  state.dipped = false;
                  state.readies += 1;
                  const silent =
                    options.notificationFault === 'ready-silent' ||
                    (options.notificationFault === 'raised-ready-silent' && state.readies > 1);
                  if (!silent) phones.delete(MADE_UP_PHONE_TOKEN_ID);
                }
              } else if (!inside) {
                state.dipped = true;
              } else if (state.dipped && options.notificationFault === 'ready-after-dip') {
                state.dipped = false;
                phones.delete(MADE_UP_PHONE_TOKEN_ID);
              }
              const judged =
                tagged.smokerReady.state === 'ready' ||
                options.notificationFault === 'warm-up-alarm';
              if (!judged || inside) {
                state.outsideFrom = undefined;
                continue;
              }
              state.outsideFrom ??= at;
              const open = tagged.alarms?.some(
                a => a.clearedAt === undefined && a.kind === 'smokerOutOfRange'
              );
              if (!open && at - state.outsideFrom >= 120_000) {
                tagged.alarms = [
                  ...(tagged.alarms ?? []),
                  {
                    id: `smokerOutOfRange:${timestamp}`,
                    kind: 'smokerOutOfRange',
                    raisedAt: timestamp,
                    temperature: probe,
                  },
                ];
              }
            }
          }
        } else if (alarmRun) {
          // #296: the Alarm rule (alarm-rule.ts) on readings 30 s apart.
          const count = Number(args[args.indexOf('--count') + 1]);
          const foodRun = (tagged?.cuts?.length ?? 0) > 0;
          const from = foodRun ? foodAlarmReadingsAt : alarmReadingsAt;
          timestamps = Array.from({ length: count }, (_, i) =>
            new Date(from + i * 30_000).toISOString()
          );
          if (foodRun) foodAlarmReadingsAt += count * 30_000;
          else alarmReadingsAt += count * 30_000;
          const open = tagged?.alarms?.find(
            a => a.clearedAt === undefined && a.kind === 'smokerOutOfRange'
          );
          const outside =
            tagged?.smokerTarget !== undefined &&
            probe !== undefined &&
            Math.abs(probe - tagged.smokerTarget) > tagged.smokerRange;
          if (
            tagged &&
            tagged.smokerReady.state === 'ready' &&
            probe !== undefined &&
            !open &&
            outside &&
            count >= 5 &&
            options.alarmFault !== 'never'
          ) {
            const raisedAt = timestamps[options.alarmFault === 'last-reading' ? count - 1 : 4];
            tagged.alarms = [
              ...(tagged.alarms ?? []),
              {
                id: `smokerOutOfRange:${raisedAt}`,
                kind: 'smokerOutOfRange',
                raisedAt,
                temperature: probe,
              },
            ];
          } else if (open && !outside && count >= 2 && options.alarmFault !== 'not-cleared') {
            open.clearedAt = timestamps[1];
          }
          // #298: stands in for the ingest route's Food Probe Lost rule
          // (alarm-rule.ts applyFoodProbeAlarmReadings): a Cut's Food Port
          // missing on readings spanning 30 s raises it at the reading that
          // makes it 30 s; two readings with it clear it at the second.
          const noFoodAt = args.indexOf('--no-food');
          const missing = noFoodAt === -1 ? undefined : Number(args[noFoodAt + 1]);
          for (const cut of tagged?.cuts ?? []) {
            const lost = tagged!.alarms?.find(
              a =>
                a.clearedAt === undefined &&
                a.kind === 'foodProbeLost' &&
                a.foodPort === cut.foodPort
            );
            if (
              !lost &&
              cut.foodPort === missing &&
              count >= 2 &&
              options.foodProbeFault !== 'never'
            ) {
              const raisedAt = timestamps[options.foodProbeFault === 'first-reading' ? 0 : 1];
              tagged!.alarms = [
                ...(tagged!.alarms ?? []),
                {
                  id: `foodProbeLost:${cut.foodPort}:${raisedAt}`,
                  kind: 'foodProbeLost',
                  raisedAt,
                  foodPort: cut.foodPort,
                  cutId: cut.id,
                },
              ];
            } else if (
              lost &&
              cut.foodPort !== missing &&
              count >= 2 &&
              options.foodProbeFault !== 'not-cleared'
            ) {
              lost.clearedAt = timestamps[options.foodProbeFault === 'cleared-first' ? 0 : 1];
            }
          }
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            desired,
            // #1024: the twin's desired unit, which `--device-url` forwards.
            // simdevice's twin line does not print it (TwinDesired).
            temperatureUnit: twinUnit,
            reported,
            applyLagMs,
            now: new Date(fakeClock.now()).toISOString(),
            ...(timestamps === undefined ? {} : { timestamps }),
            ...(options.unitFault === 'not-passed-on' || options.unitFault === 'controller-wrong'
              ? { unitFault: options.unitFault }
              : {}),
          })
        );
        return;
      }
      const authorization = request.headers['authorization'];
      const requestIdHeader = request.headers['x-request-id'];
      const requestId = typeof requestIdHeader === 'string' ? requestIdHeader : undefined;
      const traceparentHeader = request.headers['traceparent'];
      const traceparent = typeof traceparentHeader === 'string' ? traceparentHeader : undefined;
      requests.push({
        method: request.method ?? '',
        path: url.pathname + url.search,
        authorization,
        ...(requestId === undefined ? {} : { requestId }),
        ...(traceparent === undefined ? {} : { traceparent }),
      });
      apiInFlight += 1;
      let answered = false;
      const doneWith = () => {
        if (answered) return;
        answered = true;
        apiInFlight -= 1;
        checkSettled();
      };
      response.on('close', doneWith);

      // An error body's requestId, as the handlers' is: the caller's
      // X-Request-ID when it sent one, else the invocation id.
      const responseRequestId = requestId ?? 'stub-invocation';
      // HAR-77, #577: every API response carries X-Request-ID, the trace id of
      // the request's trace (stampTraceRequestId): the traceparent's when
      // sent, else a new trace's (a fixed stub id here).
      const fault = options.traceparentFault;
      const continued =
        fault === 'ignored' || (fault === 'unsampled-ignored' && traceparent?.endsWith('-00'))
          ? undefined
          : traceIdOf(traceparent);
      if (continued !== undefined) lastTraceId = continued;
      const responseTraceId =
        continued ??
        (fault === 'reused' && traceparent === undefined ? lastTraceId : undefined) ??
        (fault === 'invocation-id' && traceparent === undefined ? 'stub-invocation' : undefined) ??
        STUB_TRACE_ID;
      const send = (status: number, body: unknown, route?: StubRoute, charge?: string) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (!route || options.omitRequestIdOn !== route) {
          headers['X-Request-ID'] = responseTraceId;
        }
        const altered =
          route && options.alterBody?.route === route && status >= 200 && status < 300
            ? options.alterBody.alter(body)
            : body;
        if (route && options.omitChargeOn !== route) {
          const reported =
            route === 'POST /negotiate' ? options.negotiateCharge : (charge ?? chargeOf(route));
          if (reported !== undefined) {
            headers[REQUEST_CHARGE_HEADER] = reported;
          }
        }
        if (options.echoAuthorization && authorization) {
          headers['x-echo-authorization'] = authorization;
        }
        response.writeHead(status, headers);
        response.end(JSON.stringify(altered));
      };

      const caller =
        authorization === `Bearer ${TOKEN}`
          ? 'owner'
          : authorization === `Bearer ${PEER_TOKEN}`
            ? 'peer'
            : undefined;
      if (!caller) {
        if (options.echoAuthorization && authorization) {
          send(401, { error: `BAD ${authorization}` });
          return;
        }
        if (options.unauthenticatedBody !== undefined) {
          send(401, options.unauthenticatedBody);
          return;
        }
        // Easy Auth answers a missing token itself: no body, no X-Request-ID.
        response.writeHead(401);
        response.end();
        return;
      }
      /** HAR-77: the error envelope the handlers write (ErrorResponse). */
      const errorBody = (code: string, message = `stub: ${code}`) => ({
        error: code,
        message,
        requestId: 'stub-invocation',
      });

      const stopMatch = /^\/api\/cooks\/([^/]+)\/stop$/.exec(url.pathname);
      const cookMatch = /^\/api\/cooks\/([^/]+)$/.exec(url.pathname);
      const chartMatch = /^\/api\/cooks\/([^/]+)\/chart$/.exec(url.pathname);
      const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(url.pathname);
      const temperatureMatch = /^\/api\/temperatures\/current\/([^/]+)$/.exec(url.pathname);
      const recipeMatch = /^\/api\/recipes\/([^/]+)$/.exec(url.pathname);
      let route: StubRoute | undefined;
      if (request.method === 'GET' && url.pathname === '/api/cooks') route = 'GET /cooks';
      else if (request.method === 'POST' && url.pathname === '/api/cooks') route = 'POST /cooks';
      else if (request.method === 'POST' && stopMatch) route = 'POST /cooks/{cookId}/stop';
      else if (request.method === 'GET' && cookMatch) route = 'GET /cooks/{cookId}';
      else if (request.method === 'GET' && chartMatch) route = 'GET /cooks/{cookId}/chart';
      else if (request.method === 'GET' && url.pathname === '/api/devices') route = 'GET /devices';
      else if (request.method === 'POST' && url.pathname === '/api/devices/claim')
        route = 'POST /devices/claim';
      else if (request.method === 'GET' && deviceMatch) route = 'GET /devices/{id}';
      else if (request.method === 'PATCH' && deviceMatch) route = 'PATCH /devices/{id}';
      else if (request.method === 'DELETE' && deviceMatch) route = 'DELETE /devices/{id}';
      else if (request.method === 'GET' && temperatureMatch)
        route = 'GET /temperatures/current/{deviceId}';
      else if (request.method === 'GET' && url.pathname === '/api/temperatures/history')
        route = 'GET /temperatures/history';
      else if (request.method === 'PUT' && url.pathname === '/api/users/me')
        route = 'PUT /users/me';
      else if (request.method === 'GET' && url.pathname === '/api/users/me')
        route = 'GET /users/me';
      else if (request.method === 'GET' && url.pathname === '/api/recipes') route = 'GET /recipes';
      else if (request.method === 'POST' && url.pathname === '/api/recipes')
        route = 'POST /recipes';
      else if (request.method === 'GET' && recipeMatch) route = 'GET /recipes/{id}';
      else if (request.method === 'PATCH' && recipeMatch) route = 'PATCH /recipes/{id}';
      else if (request.method === 'DELETE' && recipeMatch) route = 'DELETE /recipes/{id}';
      else if (request.method === 'POST' && url.pathname === '/api/negotiate')
        route = 'POST /negotiate';
      // #244: the owner's phones. Not StubRoutes: only the milestone-reached
      // group sends them. Each answers with a request charge, as the API does.
      const phoneMatch = /^\/api\/users\/me\/push-tokens\/([^/]+)$/.exec(url.pathname);
      if (url.pathname === '/api/users/me/push-tokens' || phoneMatch) {
        const reply = (status: number, body?: unknown) => {
          response.writeHead(status, {
            'Content-Type': 'application/json',
            'X-Request-ID': responseTraceId,
            [REQUEST_CHARGE_HEADER]: '1.5',
          });
          response.end(body === undefined ? undefined : JSON.stringify(body));
        };
        if (request.method === 'POST' && !phoneMatch) {
          const { token } = (await readJson(request)) as { token: string };
          const id = createHash('sha256').update(token.toLowerCase()).digest('hex');
          const created = !phones.has(id);
          const registeredAt = new Date(fakeClock.now()).toISOString();
          phones.set(id, registeredAt);
          reply(created ? 201 : 200, { id, registeredAt });
        } else if (request.method === 'GET' && !phoneMatch) {
          alarmTimer();
          reply(200, { items: [...phones].map(([id, registeredAt]) => ({ id, registeredAt })) });
        } else if (request.method === 'DELETE' && phoneMatch) {
          phones.delete(phoneMatch[1]);
          reply(204);
        } else {
          send(404, errorBody('NOT_FOUND'));
        }
        return;
      }
      // #362: the Owner acknowledges a reached Milestone of a running cook.
      // Not a StubRoute: only the milestone-reached group sends it. It
      // answers with a request charge, as the API does.
      const acknowledgeMatch = /^\/api\/cooks\/([^/]+)\/milestones\/([^/]+)\/acknowledge$/.exec(
        url.pathname
      );
      if (request.method === 'POST' && acknowledgeMatch) {
        const reply = (status: number, body: unknown) => {
          response.writeHead(status, {
            'Content-Type': 'application/json',
            'X-Request-ID': responseTraceId,
            [REQUEST_CHARGE_HEADER]: '12.2',
          });
          response.end(JSON.stringify(body));
        };
        const cookId = decodeURIComponent(acknowledgeMatch[1]);
        const milestoneId = decodeURIComponent(acknowledgeMatch[2]);
        const cook = cooks.find(c => c.id === cookId && c.userId === STUB_OWNER_USER);
        if (caller !== 'owner' || !cook) {
          reply(404, errorBody('NOT_FOUND'));
          return;
        }
        if (cook.status !== 'active') {
          reply(409, errorBody('COOK_NOT_ACTIVE'));
          return;
        }
        const milestone = (cook.cuts ?? [])
          .flatMap(cut => cut.milestones)
          .find(m => m.id === milestoneId);
        if (!milestone) {
          reply(404, errorBody('NOT_FOUND'));
          return;
        }
        // A pending or already acknowledged Milestone changes nothing.
        if (milestone.state === 'reached' && options.acknowledgeFault !== 'still-reached') {
          milestone.state = 'acknowledged';
          milestone.acknowledgedAt = new Date(fakeClock.now()).toISOString();
          if (
            milestone.smokerTarget !== undefined &&
            options.acknowledgeFault !== 'no-smoker-target'
          ) {
            setStubSmokerTarget(cook, milestone.smokerTarget, milestone.acknowledgedAt);
          }
        }
        reply(200, cook);
        return;
      }
      // #370: PUT /cooks/{cookId}/smoker-target and /smoker-range
      // (update-cook-smoker.ts). Not StubRoutes: only the smoker-ready group
      // sends them. Checks in the handler's order: 400 on the body (one
      // field, above 0, at most 1000 or 200), 404 for a cook the caller does
      // not hold, 409 COOK_NOT_ACTIVE, 403 DEVICE_NOT_OWNED when the caller
      // no longer owns the cook's device; a value already set changes nothing.
      const smokerMatch = /^\/api\/cooks\/([^/]+)\/(smoker-target|smoker-range)$/.exec(
        url.pathname
      );
      if (request.method === 'PUT' && smokerMatch) {
        const reply = (status: number, body: unknown) => {
          response.writeHead(status, {
            'Content-Type': 'application/json',
            'X-Request-ID': responseTraceId,
            [REQUEST_CHARGE_HEADER]: '13.4',
          });
          response.end(JSON.stringify(body));
        };
        const field = smokerMatch[2] === 'smoker-target' ? 'smokerTarget' : 'smokerRange';
        const max = field === 'smokerTarget' ? 1000 : 200;
        const body = (await readJson(request)) as Record<string, unknown> | null;
        const value = body?.[field];
        if (
          body === null ||
          typeof body !== 'object' ||
          Object.keys(body).length !== 1 ||
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0 ||
          value > max
        ) {
          reply(400, errorBody('VALIDATION_ERROR'));
          return;
        }
        const cook = cooks.find(
          c => c.id === decodeURIComponent(smokerMatch[1]) && c.userId === STUB_OWNER_USER
        );
        if (caller !== 'owner' || !cook) {
          reply(404, errorBody('NOT_FOUND'));
          return;
        }
        if (
          cook.status !== 'active' ||
          options.smokerEditFault ===
            `${smokerMatch[2] === 'smoker-target' ? 'target' : 'range'}-refused`
        ) {
          reply(409, errorBody('COOK_NOT_ACTIVE'));
          return;
        }
        if (devices.get(cook.deviceId)?.userId !== STUB_OWNER_USER) {
          reply(403, errorBody('DEVICE_NOT_OWNED'));
          return;
        }
        if (field === 'smokerTarget') {
          setStubSmokerTarget(
            cook,
            value,
            new Date(fakeClock.now()).toISOString(),
            options.smokerEditFault
          );
        } else if (options.smokerEditFault !== 'range-ignored') {
          // A new range keeps Smoker Ready (smoker-rule.ts changeSmokerRange).
          cook.smokerRange = value;
        }
        reply(200, cook);
        return;
      }
      // #296: POST /cooks/{cookId}/alarms/{alarmId}/acknowledge
      // (acknowledge-alarm.ts). Not a StubRoute: only the smoker-ready group
      // sends it. Checks in the handler's order: 404 for a cook the caller
      // does not hold, 409 COOK_NOT_ACTIVE, 403 DEVICE_NOT_OWNED, 404 for an
      // Alarm the cook does not have; an Alarm already acknowledged or
      // cleared changes nothing and answers 200.
      const alarmMatch = /^\/api\/cooks\/([^/]+)\/alarms\/([^/]+)\/acknowledge$/.exec(url.pathname);
      if (request.method === 'POST' && alarmMatch) {
        const reply = (status: number, body: unknown) => {
          response.writeHead(status, {
            'Content-Type': 'application/json',
            'X-Request-ID': responseRequestId,
            [REQUEST_CHARGE_HEADER]: '11.2',
          });
          response.end(JSON.stringify(body));
        };
        const cook = cooks.find(
          c => c.id === decodeURIComponent(alarmMatch[1]) && c.userId === STUB_OWNER_USER
        );
        if (caller !== 'owner' || !cook) {
          reply(404, errorBody('NOT_FOUND'));
          return;
        }
        if (cook.status !== 'active') {
          reply(409, errorBody('COOK_NOT_ACTIVE'));
          return;
        }
        if (devices.get(cook.deviceId)?.userId !== STUB_OWNER_USER) {
          reply(403, errorBody('DEVICE_NOT_OWNED'));
          return;
        }
        const alarm = cook.alarms?.find(a => a.id === decodeURIComponent(alarmMatch[2]));
        if (!alarm || options.alarmAcknowledgeFault === 'refused') {
          reply(404, errorBody('NOT_FOUND'));
          return;
        }
        if (
          alarm.acknowledgedAt === undefined &&
          alarm.clearedAt === undefined &&
          options.alarmAcknowledgeFault !== 'ignored'
        ) {
          alarm.acknowledgedAt = new Date(fakeClock.now()).toISOString();
        }
        reply(200, cook);
        return;
      }
      // #243: GET /health/apns answers healthy, with no request charge (it
      // reads no Cosmos). It is not a StubRoute: no proof counts it.
      if (request.method === 'GET' && url.pathname === '/api/health/apns') {
        send(200, { status: 'healthy', responseTime: 120, requestId: responseRequestId });
        return;
      }
      if (!route) {
        send(404, errorBody('NOT_FOUND'));
        return;
      }
      // HAR-67: the peer owns nothing. The stub serves it only the routes the
      // isolation proof sends as the peer.
      const callerUser = caller === 'peer' ? STUB_PEER_USER : STUB_OWNER_USER;
      const owns = (deviceId: string) => devices.get(deviceId)?.userId === callerUser;
      const peerRoutes: StubRoute[] = [
        'POST /negotiate',
        'GET /temperatures/current/{deviceId}',
        'POST /cooks',
        'GET /cooks/{cookId}',
        'GET /cooks/{cookId}/chart',
        'DELETE /devices/{id}',
        // HAR-142: the claim proofs' second user.
        'POST /devices/claim',
        'GET /devices/{id}',
      ];
      if (caller === 'peer' && !peerRoutes.includes(route)) {
        send(404, errorBody('NOT_FOUND'));
        return;
      }

      if (options.holdRoute === route) {
        // HAR-120: never answered; the stub's close ends it.
        heldApi.push(response);
        doneWith();
        heldWaiters.splice(0).forEach(resolve => resolve());
        return;
      }

      if (options.failRoute?.route === route) {
        send(
          options.failRoute.status,
          { error: options.echoAuthorization ? `STUB_FAILURE ${authorization}` : 'STUB_FAILURE' },
          route
        );
        return;
      }

      if (route === 'POST /negotiate' && options.negotiateUnavailableReason !== undefined) {
        send(
          503,
          {
            error: 'SIGNALR_UNAVAILABLE',
            message: 'Real-time updates are unavailable. Try again later.',
            reason: options.negotiateUnavailableReason,
            requestId: 'stub-invocation',
          },
          route
        );
        return;
      }

      if (route === 'POST /negotiate') {
        const { port } = server.address() as AddressInfo;
        send(
          200,
          {
            url: `http://127.0.0.1:${port}/client/?hub=temperatureHub`,
            accessToken: caller === 'peer' ? PEER_SIGNALR_CLIENT_TOKEN : SIGNALR_CLIENT_TOKEN,
          },
          route
        );
        return;
      }

      if (route === 'PUT /users/me') {
        const body = (await readJson(request)) as Record<string, unknown>;
        if (!body?.['name'] || !body['email'] || 'id' in body || 'userId' in body) {
          send(400, errorBody('VALIDATION_ERROR'));
          return;
        }
        const created = profile === undefined;
        profile = {
          id: 'stub-tenant:stub-user',
          createdAt: (profile?.['createdAt'] as string) ?? new Date(fakeClock.now()).toISOString(),
          // As the API does on create: the defaults, deep-merged with nothing.
          preferences: structuredClone(DEFAULT_USER_PREFERENCES),
          devices: [...devices.keys()],
          name: body['name'],
          email: body['email'],
        };
        send(created ? 201 : 200, profile, route);
        return;
      }
      if (route === 'GET /users/me') {
        if (!profile) {
          send(404, errorBody('USER_NOT_FOUND'), route);
          return;
        }
        send(200, profile, route);
        return;
      }

      if (route === 'GET /recipes') {
        send(200, { recipes: [...recipes.values()] }, route);
        return;
      }
      if (route === 'POST /recipes') {
        const body = (await readJson(request)) as Record<string, unknown>;
        if (!body?.['name'] || !body['meatType'] || 'id' in body || 'userId' in body) {
          send(400, errorBody('VALIDATION_ERROR'));
          return;
        }
        const now = new Date(fakeClock.now()).toISOString();
        const recipe = {
          ...body,
          id: randomUUID(),
          userId: 'stub-tenant:stub-user',
          createdAt: now,
          updatedAt: now,
        };
        recipes.set(recipe.id, recipe);
        send(201, recipe, route);
        return;
      }
      if (recipeMatch) {
        const id = decodeURIComponent(recipeMatch[1]);
        const recipe = recipes.get(id);
        if (!recipe) {
          send(404, errorBody('RECIPE_NOT_FOUND'), route);
          return;
        }
        if (route === 'DELETE /recipes/{id}') {
          recipes.delete(id);
          const headers: Record<string, string> = { 'X-Request-ID': responseTraceId };
          if (options.omitChargeOn !== route) headers[REQUEST_CHARGE_HEADER] = RU[route];
          response.writeHead(204, headers);
          response.end();
          return;
        }
        if (route === 'PATCH /recipes/{id}') {
          const body = (await readJson(request)) as Record<string, unknown>;
          Object.assign(recipe, body, { updatedAt: new Date(fakeClock.now()).toISOString() });
        }
        send(200, recipe, route);
        return;
      }

      if (route === 'GET /temperatures/current/{deviceId}') {
        const deviceId = decodeURIComponent(temperatureMatch![1]);
        const owned = owns(deviceId);
        if (owned && deviceId === SIM_DEVICE && windowRunPending) {
          // #688: a history cookId run was started and has not reported yet.
          await windowRunPending;
        }
        if (owned && deviceId === SIM_DEVICE && windowLatest) {
          const { timestamp, cookId } = windowLatest;
          send(200, { ...simReading(timestamp), ...(cookId ? { cookId } : {}) }, route);
          return;
        }
        if (owned && deviceId === SIM_DEVICE && topupLast !== undefined) {
          // HAR-75: while a top-up is routed, each poll makes a batch readable;
          // once all of it is, the newest reading is its last.
          if (!options.simTopupNeverRouted) {
            const routed = Math.min(simPending, options.simDrainPerPoll ?? simPending);
            simPending -= routed;
            simStored += routed;
          }
          drainTotals.push(simStored);
          if (simPending === 0) {
            send(200, simReading(topupLast), route);
            return;
          }
        }
        if (owned && deviceId === SIM_DEVICE && twinReading) {
          // HAR-68: the reading the twin run sent, tagged with its cook.
          const { timestamp, cookId } = twinReading;
          send(200, { ...simReading(timestamp), ...(cookId ? { cookId } : {}) }, route);
          return;
        }
        if (owned && deviceId === SIM_DEVICE) {
          // HAR-44: the simulated device's reading arrives after a few polls.
          simPolls += 1;
          if (simRouted()) {
            send(200, simReading(simServed), route);
          } else if (simPolls === 1) {
            send(404, errorBody('NO_READINGS'), route);
          } else {
            send(200, simReading(OLDER_READINGS[OLDER_READINGS.length - 1]), route);
          }
          return;
        }
        // Nothing else writes telemetry in the stub: an owned device has no readings.
        const code = owned ? 'NO_READINGS' : 'DEVICE_NOT_FOUND';
        send(404, errorBody(options.temperatureErrorCode ?? code), route);
      } else if (route === 'GET /temperatures/history') {
        // An owned device has an empty first page; anything else is not found.
        const deviceId = url.searchParams.get('deviceId') ?? '';
        if (!devices.has(deviceId)) {
          send(404, errorBody('DEVICE_NOT_FOUND'), route);
          return;
        }
        // HAR-75: offset paging is gone; refused before any read (no RU).
        if (url.searchParams.has('offset') && !options.historyAcceptsOffset) {
          send(400, errorBody('VALIDATION_ERROR', 'offset is not supported'));
          return;
        }
        const token = url.searchParams.get('continuationToken');
        /** A page of `all` from the position `prefix`-token names, `size` long. */
        const pageOf = <T>(all: readonly T[], size: number, prefix: string) => {
          const start = token === null ? 0 : Number(token.slice(prefix.length));
          const next = Math.min(all.length, start + size);
          const hasMore = next < all.length;
          return {
            start,
            body: {
              readings: all.slice(start, next),
              limit: size,
              hasMore,
              ...(hasMore ? { continuationToken: `${prefix}${next}` } : {}),
            },
          };
        };
        const cookId = url.searchParams.get('cookId');
        if (cookId !== null) {
          // #588/#688: the Cook's Readings by time, [startTime, endTime), on
          // the stamp (the stub's enqueued time); never by their tag.
          const cook = cooks.find(
            c => c.id === cookId && c.userId === callerUser && c.deviceId === deviceId
          );
          if (!cook) {
            send(404, errorBody('NOT_FOUND'), route);
            return;
          }
          windowLatest = undefined;
          const from = Date.parse(cook.startTime);
          const to =
            cook.endTime === undefined || options.historyCookIdFault === 'open-ended'
              ? Infinity
              : Date.parse(cook.endTime);
          const limit = Number(url.searchParams.get('limit') ?? '100');
          const all = windowReadings
            .filter(r =>
              options.historyCookIdFault === 'by-tag'
                ? r.cookId === cook.id
                : Date.parse(r.timestamp) >= from && Date.parse(r.timestamp) < to
            )
            .map(r => ({ ...simReading(r.timestamp), ...(r.cookId ? { cookId: r.cookId } : {}) }));
          if (options.historyCookIdFault === 'foreign-reading' && all.length > 1) {
            // Between the first two, 500 ms after the first: no send of the group's.
            all.splice(
              1,
              0,
              simReading(new Date(Date.parse(all[0].timestamp) + 500).toISOString())
            );
          }
          if (options.historyCookIdFault === 'truncated') all.splice(1);
          send(200, pageOf(all, limit, 'c-').body, route, options.historyCookIdCharge);
          return;
        }
        const windowEnd = url.searchParams.get('endTime');
        if (deviceId === SIM_DEVICE && windowEnd !== null) {
          // #718: the history cookId group's baseline, the Cook's window asked
          // by time without `cookId`: the same Readings, [startTime, endTime).
          // As get-history.ts's parseHistoryQuery: a time that does not parse,
          // or startTime not before endTime, is a 400; no startTime is unbounded.
          const startParam = url.searchParams.get('startTime');
          const from = startParam === null ? -Infinity : Date.parse(startParam);
          const to = Date.parse(windowEnd);
          if (Number.isNaN(from) || Number.isNaN(to) || from >= to) {
            send(400, errorBody('VALIDATION_ERROR'), route);
            return;
          }
          const limit = Number(url.searchParams.get('limit') ?? '100');
          const all = windowReadings
            .filter(r => Date.parse(r.timestamp) >= from && Date.parse(r.timestamp) < to)
            .map(r => ({ ...simReading(r.timestamp), ...(r.cookId ? { cookId: r.cookId } : {}) }));
          if (options.historyWindowFault === 'short') all.pop();
          const { body } = pageOf(all, limit, 'b-');
          send(
            200,
            options.historyWindowFault === 'more'
              ? { ...body, hasMore: true, continuationToken: `b-${all.length}` }
              : body,
            route,
            options.historyWindowCharge
          );
          return;
        }
        if (deviceId === SIM_DEVICE && !url.searchParams.has('startTime')) {
          // HAR-45/75: the volume, walked by token (`v-<position>`).
          const limit = Number(url.searchParams.get('limit') ?? '100');
          const all = Array.from({ length: simStored }, (_, i) =>
            simReading(new Date(Date.UTC(2026, 10, 12) + i * 5000).toISOString())
          );
          const { start, body } = pageOf(all, limit, 'v-');
          const deep = start > 0 && !body.hasMore ? options.simDeepPageCharge : undefined;
          send(200, body, route, deep);
          return;
        }
        if (deviceId === SIM_DEVICE) {
          // HAR-44: older readings plus the sent one, in pages of two (`w-<position>`).
          const startTime = url.searchParams.get('startTime');
          if (!startTime || Number.isNaN(Date.parse(startTime))) {
            send(400, errorBody('VALIDATION_ERROR'));
            return;
          }
          const all = [...OLDER_READINGS, ...(simRouted() ? [simServed] : [])].map(simReading);
          send(200, pageOf(all, SIM_HISTORY_PAGE, 'w-').body, route);
          return;
        }
        send(200, options.emptyHistoryBody ?? { readings: [], limit: 100, hasMore: false }, route);
      } else if (route === 'GET /devices') {
        send(
          200,
          {
            devices: [...devices.values()].filter(d => d.userId === callerUser).map(withConnection),
          },
          route
        );
      } else if (route === 'POST /devices/claim') {
        // HAR-140: the device's own claim code, as it shows it; every refusal
        // is the one 403 with no request charge, as the deployed route does.
        const body = (await readJson(request)) as {
          deviceId?: string;
          claimCode?: string;
          name?: string;
          model?: string;
          location?: string;
        } | null;
        if (
          !body?.deviceId ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(body.deviceId) ||
          !body.name ||
          typeof body.claimCode !== 'string'
        ) {
          send(400, errorBody('VALIDATION_ERROR'));
          return;
        }
        const refuse = () =>
          send(403, errorBody('CLAIM_REFUSED', 'Device could not be claimed with that code'));
        const entry = claimCodes.get(body.deviceId);
        if (!entry && options.claimOracle && !enrolledIds.has(body.deviceId)) {
          send(403, errorBody('DEVICE_NOT_FOUND'));
          return;
        }
        if (
          !entry ||
          entry.code !== body.claimCode ||
          (entry.consumedBy !== undefined && entry.consumedBy !== caller)
        ) {
          refuse();
          return;
        }
        // HAR-142: held by someone else (the code was consumed by them).
        const existing = devices.get(body.deviceId);
        if (existing && existing.userId !== callerUser) {
          refuse();
          return;
        }
        entry.consumedBy = caller;
        lastHolder.set(body.deviceId, caller);
        if (existing) {
          send(200, existing, route);
          return;
        }
        const device: StubDevice = {
          id: body.deviceId,
          userId: callerUser,
          name: body.name,
          model: body.model ?? 'MeatGeek',
          location: body.location,
          isActive: true,
          claimedAt: new Date(fakeClock.now()).toISOString(),
        };
        devices.set(device.id, device);
        send(201, device, route);
      } else if (route === 'DELETE /devices/{id}') {
        // HAR-85: 403 for the peer on the owner's device, 404 for no device.
        const id = decodeURIComponent(deviceMatch![1]);
        if (!devices.has(id)) {
          send(404, errorBody('DEVICE_NOT_FOUND'), route);
          return;
        }
        if (!owns(id) && !(caller === 'peer' && options.deviceDeleteFault === 'peer-deletes')) {
          send(403, errorBody('DEVICE_NOT_OWNED'), route);
          return;
        }
        // HAR-136: a release is refused while the caller has an active cook on
        // the device, as the deployed route refuses it.
        const userId = callerUser;
        if (
          cooks.some(
            cook => cook.deviceId === id && cook.userId === userId && cook.status === 'active'
          )
        ) {
          send(409, errorBody('COOK_ACTIVE'), route);
          return;
        }
        if (options.deviceDeleteFault !== 'keeps') {
          devices.delete(id);
          // HAR-140: a release raises the claim generation: the old code is
          // dead, and the device mints a new one at its next twin sync.
          claimCodes.delete(id);
        }
        const headers: Record<string, string> = { 'X-Request-ID': responseTraceId };
        if (options.omitChargeOn !== route) headers[REQUEST_CHARGE_HEADER] = RU[route];
        response.writeHead(204, headers);
        response.end();
      } else if (route === 'GET /devices/{id}' || route === 'PATCH /devices/{id}') {
        const device = devices.get(decodeURIComponent(deviceMatch![1]));
        // HAR-142: someone else's device is the same 404 as an unknown one.
        if (!device || device.userId !== callerUser) {
          send(404, errorBody('NOT_FOUND'), route);
          return;
        }
        if (route === 'PATCH /devices/{id}') {
          // #1024: the route's own validation (update-device.ts), so the stub
          // refuses what the API refuses, a unit other than °F/°C above all.
          const validated = validateUpdateDevice(await readJson(request));
          if (!validated.ok) {
            send(400, errorBody('VALIDATION_ERROR', validated.message), route);
            return;
          }
          const body = validated.value;
          if (body.configuration && device.id === SIM_DEVICE) {
            unitPatches += 1;
            if (options.unitFault === 'patch-fails' && unitPatches > 1) {
              send(500, errorBody('INTERNAL_ERROR'), route);
              return;
            }
          }
          Object.assign(device, body.name ? { name: body.name } : {}, {
            location: body.location ?? device.location,
            ...(body.configuration
              ? { configuration: { ...device.configuration, ...body.configuration } }
              : {}),
          });
          // #1024: the stored unit is copied into the twin (device-unit-step.ts).
          const unit = device.configuration?.temperatureUnit ?? 'fahrenheit';
          if (
            device.id === SIM_DEVICE &&
            options.unitFault !== 'twin-skipped' &&
            unit !== twinUnit
          ) {
            twinUnit = unit;
            twin.version += 1;
          }
        }
        // HAR-143: only the GET carries the live connection.
        send(200, route === 'GET /devices/{id}' ? withConnection(device) : device, route);
      } else if (route === 'GET /cooks') {
        // Honours the MG-87 filters, as the deployed route does.
        const deviceId = url.searchParams.get('deviceId');
        const status = url.searchParams.get('status');
        const sorted = cooks
          .filter(cook => deviceId === null || cook.deviceId === deviceId)
          .filter(cook => status === null || cook.status === status)
          .sort((a, b) => b.startTime.localeCompare(a.startTime));
        // #345: paged like the deployed route when cooksPageSize is set.
        const size = options.cooksPageSize ?? Math.max(sorted.length, 1);
        const token = url.searchParams.get('continuationToken');
        const start = token === null ? 0 : Number(token.replace(/^c-/, ''));
        const next = start + size;
        const hasMore = next < sorted.length;
        send(
          200,
          {
            cooks: sorted.slice(start, next),
            limit: options.cooksPageSize ?? 100,
            hasMore,
            ...(hasMore ? { continuationToken: `c-${next}` } : {}),
          },
          route
        );
      } else if (route === 'GET /cooks/{cookId}') {
        // HAR-75: the caller's own cook only; a lock id is no cook.
        const id = decodeURIComponent(cookMatch![1]);
        const userId = caller === 'peer' ? 'stub-tenant:stub-peer' : 'stub-tenant:stub-user';
        const cook = cooks.find(
          candidate =>
            candidate.id === id &&
            (candidate.userId === userId || options.cookItemFault === 'peer-reads')
        );
        if (cook) {
          deviceSilentTimer(cook);
        }
        if (cook) {
          send(200, cook, route);
        } else if (id.startsWith('active-device:') && options.cookItemFault === 'lock-reads') {
          send(200, { id, userId, deviceId: id.slice('active-device:'.length) }, route);
        } else {
          send(404, errorBody('NOT_FOUND'), route);
        }
      } else if (route === 'GET /cooks/{cookId}/chart') {
        // HAR-86: the caller's own cook only, as GET /cooks/{cookId}.
        const id = decodeURIComponent(chartMatch![1]);
        const userId = caller === 'peer' ? 'stub-tenant:stub-peer' : 'stub-tenant:stub-user';
        const cook = cooks.find(
          candidate =>
            candidate.id === id &&
            (candidate.userId === userId || options.chartFault === 'peer-reads')
        );
        if (!cook) {
          send(404, errorBody('NOT_FOUND'), route);
        } else if (cook.deviceId === CHART_DEVICE) {
          // HAR-87: the standing cook's chart, in 60 s buckets from its
          // start minute to the minute of its last reading, once covered.
          if (chartReadsToCover !== undefined && !options.chartTopupNeverRolledUp) {
            chartReadsToCover -= 1;
            if (chartReadsToCover <= 0) {
              chartCoveredFrom = chartPendingFrom;
              chartReadsToCover = undefined;
            }
          }
          const startMs = Date.parse(cook.startTime);
          const startMinute = Math.floor(startMs / 60_000) * 60_000;
          const lastReading = startMs + (CHART.readings - 1) * CHART.stepSeconds * 1000;
          const points =
            chartCoveredFrom === startMs
              ? Array.from(
                  { length: Math.floor((lastReading - startMinute) / 60_000) + 1 },
                  (_, k) => ({
                    t: new Date(startMinute + k * 60_000).toISOString(),
                    smoker: { min: 224.9, max: 225.4, avg: 225.1 },
                  })
                )
              : [];
          send(
            200,
            {
              cookId: cook.id,
              deviceId: cook.deviceId,
              startTime: cook.startTime,
              bucketSeconds: 60,
              points,
            },
            route,
            options.chartCharge
          );
        } else if (options.chartFault === 'bad-body') {
          send(200, { cookId: cook.id, deviceId: cook.deviceId, points: 'none' }, route);
        } else {
          send(
            200,
            {
              cookId: cook.id,
              deviceId: cook.deviceId,
              startTime: cook.startTime,
              ...(cook.endTime ? { endTime: cook.endTime } : {}),
              bucketSeconds: 60,
              points: [
                {
                  t: cook.startTime.slice(0, 16) + ':00.000Z',
                  smoker: { min: 224.9, max: 225.4, avg: 225.1 },
                },
              ],
            },
            route
          );
        }
      } else if (route === 'POST /cooks') {
        const body = (await readJson(request)) as Partial<StubCook>;
        if (!body?.id || !/^[0-9a-f-]{36}$/i.test(body.id) || !body.deviceId || !body.name) {
          send(400, errorBody('VALIDATION_ERROR'));
          return;
        }
        // HAR-26: a cook only starts on a device the caller registered.
        if (!options.allowAnyDevice && !owns(body.deviceId)) {
          send(403, errorBody('DEVICE_NOT_OWNED'), route);
          return;
        }
        const cook: StubCook = {
          id: body.id,
          userId: caller === 'peer' ? 'stub-tenant:stub-peer' : 'stub-tenant:stub-user',
          deviceId: body.deviceId,
          name: body.name,
          status: 'active',
          startTime: new Date(fakeClock.now()).toISOString(),
          notes: body.notes,
          ...(body.smokerTarget === undefined ? {} : { smokerTarget: body.smokerTarget }),
          // #370: the start's Smoker Target opens the history; the range is
          // the Owner's default (start-cook.ts).
          smokerTargets:
            body.smokerTarget === undefined
              ? []
              : [
                  {
                    temperature: body.smokerTarget,
                    setAt: new Date(fakeClock.now()).toISOString(),
                  },
                ],
          smokerRange: STUB_DEFAULT_SMOKER_RANGE,
          smokerReady: { state: 'pending' },
          // #362: the server sets each Milestone's state.
          ...(body.cuts === undefined
            ? {}
            : {
                cuts: body.cuts.map(cut => ({
                  ...cut,
                  milestones: cut.milestones.map(m => ({ ...m, state: 'pending' as const })),
                })),
              }),
        };
        cooks.push(cook);
        pushCookEvent('cook_started', cook);
        if (cook.deviceId === SIM_DEVICE) {
          // HAR-66/68: the twin follows the stored cook; a failed PATCH is a 503
          // and the cook stays saved.
          if (options.twinUpdateFails && requestId?.startsWith('acceptance-twin-')) {
            send(
              503,
              {
                error: 'DEVICE_TWIN_UPDATE_FAILED',
                message: 'The cook was saved, but the device twin was not updated.',
                cookId: cook.id,
                reason: TWIN_FAILURE_REASON,
                requestId: 'stub-invocation',
              },
              route
            );
            return;
          }
          syncTwin(requestId ?? 'stub-invocation');
        }
        send(201, cook, route);
      } else {
        const cook = cooks.find(candidate => candidate.id === decodeURIComponent(stopMatch![1]));
        if (!cook) {
          send(404, errorBody('NOT_FOUND'), route);
          return;
        }
        cook.status = 'completed';
        cook.endTime = new Date(fakeClock.now()).toISOString();
        pushCookEvent('cook_stopped', cook);
        if (cook.deviceId === SIM_DEVICE) {
          syncTwin(requestId ?? 'stub-invocation');
        }
        send(200, cook, route);
      }
    })().catch(() => {
      response.writeHead(500);
      response.end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  fakeClock.settle = settled;
  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    requests,
    twinRuns,
    simUnit: () => devices.get(SIM_DEVICE)?.configuration?.temperatureUnit,
    signalRRequests,
    topups,
    livePushes,
    cookPushes,
    phoneIds: () => [...phones.keys()],
    simCooks: () =>
      cooks.filter(c => c.deviceId === SIM_DEVICE).map(({ id, status }) => ({ id, status })),
    cookWindow: id => {
      const cook = cooks.find(c => c.id === id);
      if (!cook || cook.endTime === undefined) throw new Error(`no stopped cook ${id}`);
      return { startTime: cook.startTime, endTime: cook.endTime };
    },
    simAlarms: () => cooks.filter(c => c.deviceId === SIM_DEVICE).map(c => c.alarms ?? []),
    drainTotals,
    chartTopups,
    chartCooks: () =>
      cooks
        .filter(c => c.deviceId === CHART_DEVICE)
        .map(({ id, status, startTime, endTime }) => ({
          id,
          status,
          startTime,
          ...(endTime ? { endTime } : {}),
        })),
    chartRegistered: () => devices.has(CHART_DEVICE),
    activeCookDevices: () =>
      cooks
        .filter(c => c.status === 'active')
        .map(c => c.deviceId)
        .sort(),
    deviceIds: () => [...devices.keys()].sort(),
    scriptRuns,
    enrolledIds: () =>
      [...new Set([...enrolledIds, ...hubIds])]
        .filter(id => id !== SIM_DEVICE && id !== CHART_DEVICE)
        .sort(),
    mintedCodes,
    freshSends,
    revokedSendHangs: options.revokedSendHangs ?? false,
    windowReadings,
    holdCurrentUntilReported: ended => {
      windowRunPending = new Promise<void>(resolve => {
        windowRunReported = resolve;
        void ended.then(() => resolve());
      });
    },
    revokedIds: () => [...revokedIds].sort(),
    sendTimes,
    settled,
    whenHeld: () =>
      new Promise<void>(resolve => {
        if (heldApi.length > 0) resolve();
        else heldWaiters.push(resolve);
      }),
    whenSendHung: () =>
      new Promise<void>(resolve => {
        if (freshSends.some(send => send.hung)) resolve();
        else hungWaiters.push(resolve);
      }),
    close: () =>
      new Promise<void>(resolve => {
        // End what is still open, so close() waits on nothing: held polls get
        // the 204 that tells a client the connection is over, and a held API
        // request an empty 503.
        for (const connection of signalRConnections.values()) {
          connection.closed = true;
          flushPoll(connection);
        }
        for (const held of heldApi.splice(0)) {
          if (!held.writableEnded) held.writeHead(503).end();
        }
        // Every proof is over by now, so no socket is still wanted: a stopping
        // SignalR client can leave one open with no request on it, which
        // close() alone would wait on until the client drops it.
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export interface Run extends RunResult {
  readonly output: string;
  readonly lines: readonly string[];
}

export async function run(
  env: Record<string, string | undefined>,
  groups?: readonly ProofGroup[]
): Promise<Run> {
  const lines: string[] = [];
  const result = await runAcceptance({
    env,
    write: line => lines.push(line),
    groups,
    deviceScriptsDir,
  });
  return { ...result, lines, output: lines.join('\n') };
}

export let fakeDir: string;

/**
 * A stand-in for `simdevice`: a Node script, run through its shebang, that
 * prints one JSON line per reading the way simdevice does, or misbehaves as
 * `mode` says. In `ok` mode it exits 2 unless it got `--count 1` (the round
 * trip) or `--count N --inflight M --interval D` (a HAR-45/46 top-up) and the credential
 * arrived through its environment, so the runner's hand-over is checked too.
 * A top-up is reported to the running stub first, so the stub can serve it;
 * so is a `--count 1` send (HAR-63), so the stub can push it to SignalR clients.
 * `topup-exit1` sends the round trip's reading but fails a top-up; `hang`
 * never exits.
 */
function writeFakeSimdevice(mode: FakeMode): string {
  const path = join(fakeDir, `simdevice-${mode}`);
  const notifyUrl = stub ? `${stub.baseUrl}/__simdevice/sent` : '';
  const script = `#!${process.execPath}
const mode = ${JSON.stringify(mode)};
const line = o => process.stdout.write(JSON.stringify(o) + '\\n');
// HAR-120: sentAt is the stub's fake time when the send was reported, never this process's clock.
let sentAt = ${JSON.stringify(new Date(FakeClock.EPOCH).toISOString())};
const reading = timestamp => ({ messageId: 'f'.repeat(64), deviceId: ${JSON.stringify(SIM_DEVICE)}, timestamp, sentAt });
const args = process.argv.slice(2).join(' ');
// HAR-140: DPS mode, the device named by MEATGEEK_DEVICE_ID with its own state
// dir (made by identity init, or by the test for a standing device).
const dpsDevice = process.env.MEATGEEK_DEVICE_ID || '';
const dpsStored = (() => {
  try {
    return JSON.parse(require('fs').readFileSync(require('path').join(process.env.MEATGEEK_STATE_DIR || '', 'identity.json'), 'utf8')).deviceId;
  } catch {
    return undefined;
  }
})();
// HAR-146: no SIMDEVICE_* variable reaches the child, and no bearer token.
const dpsHandedOver = dpsDevice !== '' && dpsStored === dpsDevice && !!process.env.MEATGEEK_DPS_ID_SCOPE && !process.env.ACCEPTANCE_BEARER_TOKEN && !Object.keys(process.env).some(k => k.startsWith('SIMDEVICE_'));
const handedOver = dpsHandedOver && dpsDevice === ${JSON.stringify(SIM_DEVICE)};
const chartHandedOver = dpsHandedOver && dpsDevice === ${JSON.stringify(CHART_DEVICE)};
// HAR-87: a chart top-up, stamped start + i × step.
const chartTopup = /^--count ([1-9][0-9]*) --start ([^ ]+) --step ([1-9][0-9]*)s --inflight [1-9][0-9]* --interval [0-9]+ms$/.exec(args);
const topup = /^--count ([1-9][0-9]*) --inflight [1-9][0-9]* --interval [0-9]+ms$/.exec(args);
const twin = /^--twin --count ([0-9]+)(?: --interval (?:1s|2s|30s))?(?: --start [^ ]+ --step [1-9][0-9]*s)?(?: --smoker [0-9]+)?(?: --no-food [1-4])? --timeout (?:60s|3m --device-url (http:[^ ]+))$/.exec(args);
// HAR-140: a fresh device. identity init makes a state dir; in DPS mode a
// --twin --count 0 registers through the stub's fake DPS (which mints the
// claim code); claim-code prints the stub's claim state. In every mode.
const fs = require('fs');
const pathJoin = require('path').join;
const argv = process.argv.slice(2);
const stubBase = ${JSON.stringify(stub ? stub.baseUrl : '')};
const freshId = process.env.MEATGEEK_DEVICE_ID || '';
const FAKE_PEM = '-----BEGIN CERTIFICATE-----\\nZmFrZS1jZXJ0\\n-----END CERTIFICATE-----\\\n';
let handledFresh = true;
if (argv[0] === 'claim-code' && argv[1] === '--state-dir' && argv.length === 3) {
  let id;
  try {
    id = JSON.parse(fs.readFileSync(pathJoin(argv[2], 'identity.json'), 'utf8')).deviceId;
  } catch {
    process.stderr.write('claim-code: no identity in the state dir\\n');
    process.exit(1);
  }
  fetch(stubBase + '/__simdevice/claim-state?deviceId=' + encodeURIComponent(id)).then(r => {
    if (r.status === 404) process.exit(3);
    return r.json().then(body => line(body));
  }, () => process.exit(1));
} else if (argv[0] === 'identity' && argv[1] === 'init') {
  const id = argv[argv.indexOf('--device-id') + 1];
  const dir = argv[argv.indexOf('--state-dir') + 1];
  if (id !== freshId || dir !== process.env.MEATGEEK_STATE_DIR) {
    process.stderr.write('fake simdevice: identity init for another device\\n');
    process.exit(2);
  }
  // The real layout (data-pusher identity.go): key and certificate under identity/.
  fs.mkdirSync(pathJoin(dir, 'identity'), { recursive: true });
  fs.writeFileSync(pathJoin(dir, 'identity', 'device.key'), 'fake private key');
  fs.writeFileSync(pathJoin(dir, 'identity', 'device.crt'), FAKE_PEM);
  fs.writeFileSync(pathJoin(dir, 'identity.json'), JSON.stringify({ deviceId: id }));
  process.stdout.write(FAKE_PEM);
} else if (freshId.startsWith('acceptance-') && args === '--count 1') {
  // HAR-142: a fresh device sends one reading, through the stub's fake hub.
  if (!dpsHandedOver) {
    process.stderr.write('fake simdevice: bad DPS hand-over: ' + args + '\\n');
    process.exit(2);
  }
  fetch(stubBase + '/__simdevice/fresh-send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: freshId }),
  }).then(r => {
    if (!r.ok) {
      process.stderr.write('{"level":"info","msg":"iothub: hub assigned"}\\n');
      process.stderr.write('simdevice: send reading 1 of 1: iothub: publish failed after retry: iothub: find the hub: provision: DPS refused the enrollment: the enrollment for ' + freshId + ' is disabled\\n');
      process.exit(1);
    }
    return r.json().then(body => body.hang ? setInterval(() => undefined, 1000) : line({ messageId: 'f'.repeat(64), deviceId: freshId, timestamp: body.timestamp, sentAt: body.now }));
  }, () => process.exit(1));
} else if (freshId.startsWith('acceptance-') || (dpsDevice !== '' && args === '--twin --count 0 --timeout 6m')) {
  if (args !== '--twin --count 0 --timeout 6m' || !dpsHandedOver) {
    process.stderr.write('fake simdevice: bad DPS hand-over: ' + args + '\\n');
    process.exit(2);
  }
  fetch(stubBase + '/__simdevice/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: freshId }),
  }).then(r => {
    if (!r.ok) {
      process.stderr.write('dps: registration refused: the device is not enrolled\\n');
      process.exit(1);
    }
    line({ event: 'twin', desired: {}, reported: {} });
  }, () => process.exit(1));
} else {
  handledFresh = false;
}
if (handledFresh) {
  // done above
} else if (mode === 'ok' && chartTopup && chartHandedOver) {
  fetch(${JSON.stringify(notifyUrl)}, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args: process.argv.slice(2) }),
  }).then(r => r.json()).then(body => {
    sentAt = body.now;
    const start = Date.parse(chartTopup[2]);
    for (let i = 0; i < Number(chartTopup[1]); i++) {
      line({ ...reading(new Date(start + i * Number(chartTopup[3]) * 1000).toISOString()), deviceId: ${JSON.stringify(CHART_DEVICE)} });
    }
  }, () => {
    process.stderr.write('fake simdevice: could not report the chart top-up\\n');
    process.exit(3);
  });
} else if ((mode === 'ok' || mode === 'topup-exit1') && twin && handedOver) {
  // HAR-68: reconnect, read the stub's twin (it applies desired to reported),
  // print the twin line, then the reading carrying the cook.
  fetch(${JSON.stringify(stub ? `${stub.baseUrl}/__simdevice/twin` : '')}, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args: process.argv.slice(2) }),
  })
    .then(r => r.json())
    .then(({ desired, reported, applyLagMs, now, timestamps, temperatureUnit, unitFault }) => {
      sentAt = now;
      line({ event: 'twin', desired, reported, ...(applyLagMs === undefined ? {} : { applyLagMs }) });
      if (twin[2]) {
        // #1024: --device-url, as unitsync does: POST the twin's unit to the
        // controller's set_temperature_unit, then print the unit line once it
        // confirms (simdevice's awaitUnit).
        const unit = temperatureUnit;
        if (unit !== 'fahrenheit' && unit !== 'celsius') {
          process.stderr.write('simdevice: the twin names no temperatureUnit that is fahrenheit or celsius\\n');
          process.exit(1);
        }
        if (unitFault === 'not-passed-on') {
          line({ event: 'unit', temperatureUnit: unit });
          return;
        }
        const sent = unitFault === 'controller-wrong' ? (unit === 'celsius' ? 'fahrenheit' : 'celsius') : unit;
        return fetch(twin[2] + '/api/robots/MeatGeekBot/commands/set_temperature_unit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ temperatureUnit: sent }),
        }).then(r => r.json()).then(body => {
          if (JSON.parse(body.result).temperatureUnit !== sent) {
            process.stderr.write('simdevice: the controller did not confirm the temperature unit\\n');
            process.exit(1);
          }
          line({ event: 'unit', temperatureUnit: unit });
        });
      }
      if (timestamps) {
        // #296: the stub stamps --interval 30s readings.
        for (const timestamp of timestamps) line(reading(timestamp));
        return;
      }
      if (twin[1] !== '0') line(reading(${JSON.stringify(TWIN_TIMESTAMP)}));
      if (twin[1] === '2') line(reading(${JSON.stringify(TWIN_SECOND_TIMESTAMP)}));
    }, () => {
      process.stderr.write('fake simdevice: no twin response\\n');
      process.exit(1);
    });
} else if (mode === 'ok' || mode === 'topup-exit1') {
  const windowRun = args === ${JSON.stringify(WINDOW_UNTAGGED_ARGS)};
  if (!handedOver || (args !== '--count 1' && !topup && !windowRun)) {
    process.stderr.write('fake simdevice: bad hand-over: ' + args + '\\n');
    process.exit(2);
  }
  if (windowRun) {
    // #688: the history cookId group's untagged run, stamped by the stub.
    fetch(${JSON.stringify(notifyUrl)}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: process.argv.slice(2) }),
    }).then(r => r.json()).then(body => {
      sentAt = body.now;
      for (const timestamp of body.timestamps) line(reading(timestamp));
    }, () => {
      process.stderr.write('fake simdevice: could not report the run\\n');
      process.exit(3);
    });
  } else if (!topup) {
    process.stderr.write('connected\\n');
    const print = () => line(reading(${JSON.stringify(SIM_TIMESTAMP)}));
    // HAR-63: tell the stub, so it can push the reading to SignalR clients.
    if (${JSON.stringify(notifyUrl)}) {
      fetch(${JSON.stringify(notifyUrl)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: process.argv.slice(2) }),
      }).then(r => r.json()).then(body => { sentAt = body.now; print(); }, print);
    } else {
      print();
    }
  } else if (mode === 'topup-exit1') {
    process.stderr.write('send reading 3 of ' + topup[1] + ': connection lost\\nmore detail\\n');
    process.exit(1);
  } else {
    fetch(${JSON.stringify(notifyUrl)}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: process.argv.slice(2) }),
    }).then(r => r.json()).then(body => {
      sentAt = body.now;
      for (let i = 0; i < Number(topup[1]); i++) line(reading(new Date(${TOPUP_EPOCH} + i * 50).toISOString()));
    }, () => {
      process.stderr.write('fake simdevice: could not report the top-up\\n');
      process.exit(3);
    });
  }
} else if (mode === 'hang') {
  setInterval(() => undefined, 1000);
} else {
  process.stderr.write('send failed: connection refused\\nmore detail\\n');
  process.exit(1);
}
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

/**
 * HAR-140: stand-ins for enrol-device.sh and delete-device.sh, written next to
 * each other as the runner expects. Each checks the runner's hand-over (login
 * auth, both host names, no bearer token or device credential in its
 * environment) and its own rules (enrol: the certificate file exists; delete:
 * `--only-prefix` is given and the id starts with it, else exit 4), then has
 * the stub do the work and prints the stub's result line.
 */
export function writeFakeDeviceScripts(
  hang?: 'enrol-device.sh' | 'delete-device.sh' | 'revoke-device.sh'
): string {
  const dir = mkdtempSync(join(fakeDir, 'scripts-'));
  if (hang) hangingScriptDirs.add(dir);
  for (const script of ['enrol-device.sh', 'delete-device.sh', 'revoke-device.sh']) {
    const path = join(dir, script);
    writeFileSync(
      path,
      `#!${process.execPath}
const script = ${JSON.stringify(script)};
if (${JSON.stringify(hang === script)}) setInterval(() => undefined, 1000);
else {
const args = process.argv.slice(2);
const get = flag => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const fail = (code, message) => { process.stderr.write(script + ': ' + message + '\\n'); process.exit(code); };
if (get('--auth-type') !== 'login' || get('--dps') !== ${JSON.stringify(DPS_HOST)} || get('--hub') !== ${JSON.stringify(HUB_HOST)}) fail(2, 'bad hand-over: ' + args.join(' '));
if (process.env.ACCEPTANCE_BEARER_TOKEN || process.env.ACCEPTANCE_PEER_BEARER_TOKEN || Object.keys(process.env).some(k => k.startsWith('SIMDEVICE_')) || process.env.MEATGEEK_STATE_DIR) fail(2, 'handed a secret');
const id = get('--device-id');
if (!id) fail(2, '--device-id is required');
if (script === 'enrol-device.sh' && !require('fs').existsSync(get('--certificate') || '')) fail(2, 'cannot read the certificate');
if (script === 'revoke-device.sh' && !args.includes('--skip-telemetry')) fail(1, 'no Graph access: pass --skip-telemetry');
if (script === 'delete-device.sh') {
  const prefix = get('--only-prefix');
  if (!prefix) fail(2, '--only-prefix is required');
  if (!id.startsWith(prefix)) fail(4, 'refusing to delete device ' + id);
}
fetch(${JSON.stringify(stub ? `${stub.baseUrl}/__scripts/run` : '')}, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ script, args }),
}).then(r => r.json()).then(body => process.stdout.write(body.line + '\\n'), () => fail(1, 'no stub'));
}
`
    );
    chmodSync(path, 0o755);
  }
  return dir;
}

/** HAR-140: fake device-script dirs with a script that never exits. Those
 *  always run as real children, so the runner's kill is what ends them. */
const hangingScriptDirs = new Set<string>();

/**
 * HAR-140: when false, every child the runner starts is a real process.
 * {@link inProcessSpawn} is the default; a test of the hand-over itself sets
 * this to false.
 */
let inProcessChildren = true;

const FAKE_PEM = '-----BEGIN CERTIFICATE-----\nZmFrZS1jZXJ0\n-----END CERTIFICATE-----\n';

/**
 * A child process that runs `work` in this process: what `work` writes goes to
 * its stdout and stderr, and the number it returns is its exit code.
 */
function inProcessChild(
  work: (out: (text: string) => void, err: (text: string) => void) => Promise<number>
): ChildProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: () => false });
  // A microtask, so the caller's listeners are attached first.
  void Promise.resolve().then(async () => {
    let code: number;
    try {
      code = await work(
        text => stdout.write(text),
        text => stderr.write(text)
      );
    } catch (error) {
      stderr.write(`in-process fake: ${(error as Error).message}\n`);
      code = 1;
    }
    const ended = Promise.all([once(stdout, 'end'), once(stderr, 'end')]);
    stdout.end();
    stderr.end();
    await ended;
    child.emit('close', code);
  });
  return child as unknown as ChildProcess;
}

/**
 * HAR-140: the fresh-device steps, answered in this process. A full suite run
 * makes about 18 of these child processes per three fresh devices (six steps
 * each; HAR-142 brought it to eight devices), and the self-test runs the
 * suite well over a hundred times, so
 * starting real ones made this file four times slower.
 *
 * Each branch does what the matching branch of the fake scripts
 * ({@link writeFakeSimdevice}, {@link writeFakeDeviceScripts}) does, with the
 * same checks of the arguments and environment the runner hands over, and
 * against the same stub routes. The two must agree. The DPS-mode test sets
 * {@link inProcessChildren} to false and runs the real ones. Anything else
 * (sends, top-ups, twin reconnects, a hanging script, and a fresh device's
 * `--count 1` in a run whose revoked send hangs) is a real child.
 */
const inProcessSpawn: Spawn = (bin, args, env) => {
  const hangingSend = stub?.revokedSendHangs === true && args.join(' ') === '--count 1';
  const fresh =
    inProcessChildren && stub && !hangingSend
      ? freshDeviceStep(bin, args, env, stub.baseUrl)
      : undefined;
  if (fresh) return inProcessChild(fresh);
  const child = realSpawn(bin, args, env);
  const joined = args.join(' ');
  if (
    stub &&
    basename(bin) !== 'simdevice-hang' &&
    (joined === WINDOW_UNTAGGED_ARGS || joined === WINDOW_TAGGED_ARGS)
  ) {
    // #688: the proof polls the current reading while this run sends; the
    // stub answers once the run has reported (or ended), not before.
    stub.holdCurrentUntilReported(once(child, 'close'));
  }
  return child;
};

type ChildWork = (out: (text: string) => void, err: (text: string) => void) => Promise<number>;

function freshDeviceStep(
  bin: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  stubBase: string
): ChildWork | undefined {
  const script = basename(bin);
  if (
    (script === 'enrol-device.sh' ||
      script === 'delete-device.sh' ||
      script === 'revoke-device.sh') &&
    dirname(bin).startsWith(fakeDir) &&
    !hangingScriptDirs.has(dirname(bin))
  ) {
    return async (out, err) => {
      const get = (flag: string) => {
        const i = argv.indexOf(flag);
        return i < 0 ? undefined : argv[i + 1];
      };
      const fail = (code: number, message: string) => {
        err(`${script}: ${message}\n`);
        return code;
      };
      if (
        get('--auth-type') !== 'login' ||
        get('--dps') !== DPS_HOST ||
        get('--hub') !== HUB_HOST
      ) {
        return fail(2, `bad hand-over: ${argv.join(' ')}`);
      }
      if (
        env['ACCEPTANCE_BEARER_TOKEN'] ||
        env['ACCEPTANCE_PEER_BEARER_TOKEN'] ||
        Object.keys(env).some(name => name.startsWith('SIMDEVICE_')) ||
        env['MEATGEEK_STATE_DIR']
      ) {
        return fail(2, 'handed a secret');
      }
      const id = get('--device-id');
      if (!id) return fail(2, '--device-id is required');
      if (script === 'enrol-device.sh' && !existsSync(get('--certificate') ?? '')) {
        return fail(2, 'cannot read the certificate');
      }
      // #585: CI's identity has no Graph access, so revoke-device.sh would
      // fail reading the device-telemetry app without --skip-telemetry.
      if (script === 'revoke-device.sh' && !argv.includes('--skip-telemetry')) {
        return fail(1, 'no Graph access: pass --skip-telemetry');
      }
      if (script === 'delete-device.sh') {
        const prefix = get('--only-prefix');
        if (!prefix) return fail(2, '--only-prefix is required');
        if (!id.startsWith(prefix)) return fail(4, `refusing to delete device ${id}`);
      }
      const response = await fetch(`${stubBase}/__scripts/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script, args: argv }),
      });
      out(`${((await response.json()) as { line: string }).line}\n`);
      return 0;
    };
  }
  if (!basename(bin).startsWith('simdevice-') || dirname(bin) !== fakeDir) {
    return undefined;
  }
  const args = argv.join(' ');
  const line = (out: (text: string) => void, value: unknown) => out(`${JSON.stringify(value)}\n`);
  const freshId = env['MEATGEEK_DEVICE_ID'] ?? '';
  if (argv[0] === 'claim-code' && argv[1] === '--state-dir' && argv.length === 3) {
    return async (out, err) => {
      let id: string;
      try {
        id = JSON.parse(readFileSync(join(argv[2], 'identity.json'), 'utf8')).deviceId;
      } catch {
        err('claim-code: no identity in the state dir\n');
        return 1;
      }
      const response = await fetch(
        `${stubBase}/__simdevice/claim-state?deviceId=${encodeURIComponent(id)}`
      );
      if (response.status === 404) return 3;
      line(out, await response.json());
      return 0;
    };
  }
  if (argv[0] === 'identity' && argv[1] === 'init') {
    return async (out, err) => {
      const id = argv[argv.indexOf('--device-id') + 1];
      const dir = argv[argv.indexOf('--state-dir') + 1];
      if (id !== freshId || dir !== env['MEATGEEK_STATE_DIR']) {
        err('fake simdevice: identity init for another device\n');
        return 2;
      }
      // The real layout (data-pusher identity.go): key and certificate under identity/.
      mkdirSync(join(dir, 'identity'), { recursive: true });
      writeFileSync(join(dir, 'identity', 'device.key'), 'fake private key');
      writeFileSync(join(dir, 'identity', 'device.crt'), FAKE_PEM);
      writeFileSync(join(dir, 'identity.json'), JSON.stringify({ deviceId: id }));
      out(FAKE_PEM);
      return 0;
    };
  }
  const register = '--twin --count 0 --timeout 6m';
  const storedId = () => {
    try {
      return JSON.parse(
        readFileSync(join(env['MEATGEEK_STATE_DIR'] ?? '', 'identity.json'), 'utf8')
      ).deviceId as string;
    } catch {
      return undefined;
    }
  };
  const noSimdeviceVariable = () => !Object.keys(env).some(name => name.startsWith('SIMDEVICE_'));
  const dpsHandedOver = () =>
    storedId() === freshId &&
    !!env['MEATGEEK_DPS_ID_SCOPE'] &&
    !env['ACCEPTANCE_BEARER_TOKEN'] &&
    noSimdeviceVariable();
  if (freshId.startsWith('acceptance-') && args === '--count 1') {
    // HAR-142: a fresh device sends one reading, through the stub's fake hub.
    return async (out, err) => {
      if (!dpsHandedOver()) {
        err(`fake simdevice: bad DPS hand-over: ${args}\n`);
        return 2;
      }
      const response = await fetch(`${stubBase}/__simdevice/fresh-send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: freshId }),
      });
      if (!response.ok) {
        // As simdevice does: its logs first, its own failure line last.
        err('{"level":"info","msg":"iothub: hub assigned"}\n');
        err(
          'simdevice: send reading 1 of 1: iothub: publish failed after retry: iothub: find the hub: ' +
            `provision: DPS refused the enrollment: the enrollment for ${freshId} is disabled\n`
        );
        return 1;
      }
      const { now, timestamp } = (await response.json()) as { now: string; timestamp: string };
      line(out, { messageId: 'f'.repeat(64), deviceId: freshId, timestamp, sentAt: now });
      return 0;
    };
  }
  if (freshId.startsWith('acceptance-') || (freshId !== '' && args === register)) {
    return async (out, err) => {
      let stored: string | undefined;
      try {
        stored = JSON.parse(
          readFileSync(join(env['MEATGEEK_STATE_DIR'] ?? '', 'identity.json'), 'utf8')
        ).deviceId;
      } catch {
        stored = undefined;
      }
      const handedOver =
        stored === freshId &&
        !!env['MEATGEEK_DPS_ID_SCOPE'] &&
        !env['ACCEPTANCE_BEARER_TOKEN'] &&
        noSimdeviceVariable();
      if (args !== register || !handedOver) {
        err(`fake simdevice: bad DPS hand-over: ${args}\n`);
        return 2;
      }
      const response = await fetch(`${stubBase}/__simdevice/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: freshId }),
      });
      if (!response.ok) {
        err('dps: registration refused: the device is not enrolled\n');
        return 1;
      }
      line(out, { event: 'twin', desired: {}, reported: {} });
      return 0;
    };
  }
  return undefined;
}

/** HAR-140: the fake services' host names the runner hands the scripts. */
export const DPS_HOST = 'stub-dps.azure-devices-provisioning.net';
export const HUB_HOST = 'stub-hub.azure-devices.net';
/** The DPS inputs a stub run has, so fresh devices run in DPS mode. */
export const dpsEnv = {
  ACCEPTANCE_DPS_ID_SCOPE: '0ne00STUB01',
  ACCEPTANCE_DPS_HOST: DPS_HOST,
  ACCEPTANCE_IOT_HUB_HOST: HUB_HOST,
};
/** The fake device scripts of the current stub run, handed to the runner. */
export let deviceScriptsDir: string | undefined;

/**
 * HAR-140: a standing device's state dir, as the workflow's `identity init`
 * leaves it. A standing device can then show a claim code.
 */
export function standingStateDir(id: string): string {
  const dir = mkdtempSync(join(fakeDir, 'state-'));
  writeFileSync(join(dir, 'identity.json'), JSON.stringify({ deviceId: id }));
  return dir;
}

/** The HAR-44 variables, with the fake simdevice in `mode`. HAR-146: the
 *  simulated device runs in DPS mode, the only mode, from its own state dir. */
export function simEnv(mode: FakeMode = 'ok'): Record<string, string> {
  return {
    ACCEPTANCE_DPS_ID_SCOPE: dpsEnv.ACCEPTANCE_DPS_ID_SCOPE,
    ACCEPTANCE_SIM_DEVICE_ID: SIM_DEVICE,
    ACCEPTANCE_SIM_STATE_DIR: standingStateDir(SIM_DEVICE),
    ACCEPTANCE_SIMDEVICE_BIN: writeFakeSimdevice(mode),
  };
}

export let stub: Stub | undefined;

/** Run every proof group (or only `groups`) against a fresh stub, with both
 *  standing devices as CI runs them. */
export async function runAgainstStub(
  options: StubOptions = {},
  mode: FakeMode = 'ok',
  groups?: readonly ProofGroup[]
): Promise<Run> {
  stub = await startStub(options);
  deviceScriptsDir = writeFakeDeviceScripts();
  return run(
    {
      ACCEPTANCE_BASE_URL: stub.baseUrl,
      ACCEPTANCE_BEARER_TOKEN: TOKEN,
      ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
      ...simEnv(mode),
      ...chartEnv(),
      ...dpsEnv,
    },
    groups
  );
}

const realVolume = { ...VOLUME };
const realChart = { ...CHART };

/** Installs the fake clock, the in-process spawn and the stub cleanup around every test of the calling spec file. */
export function installStubHarness(): void {
  beforeAll(() => {
    fakeDir = mkdtempSync(join(tmpdir(), 'acceptance-simdevice-'));
    // HAR-120: every wait keeps its live value (ROUNDTRIP_POLL, LIVE_WAIT,
    // ISOLATION_WAIT, TWIN_POLL, START_RETRY, the polls in VOLUME and CHART):
    // they run on the fake clock. Only the volumes shrink.
    // HAR-45: a long cook is 8,640 readings, walked 1,000 a page. Here a few
    // hundred walked 100 a page, so a walk is several pages.
    VOLUME.target = 240;
    VOLUME.margin = 6;
    VOLUME.pageLimit = 100;
    // HAR-87: 12 h of readings 5 s apart; here 10 min of them (120).
    CHART.readings = 120;
  });

  afterAll(() => {
    Object.assign(VOLUME, realVolume);
    Object.assign(CHART, realChart);
    rmSync(fakeDir, { recursive: true, force: true });
  });

  let restoreSpawn: (() => void) | undefined;

  beforeEach(() => {
    fakeClock = new FakeClock();
    restoreClock = setClock(fakeClock);
    inProcessChildren = true;
    restoreSpawn = setSpawn(inProcessSpawn);
  });

  afterEach(async () => {
    await stub?.close();
    stub = undefined;
    deviceScriptsDir = undefined;
    restoreClock?.();
    restoreClock = undefined;
    restoreSpawn?.();
    restoreSpawn = undefined;
  });
}

/** The RU summary row for a route, e.g. `  POST /cooks   1   11.43   11.43`. */
export function summaryRow(output: string, route: string): string | undefined {
  const summary = output.split('RU per route')[1] ?? '';
  return summary.split('\n').find(line => new RegExp(`^\\s+${escape(route)}\\s+\\d`).test(line));
}

export function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const ROUTES: CookRoute[] = ['POST /cooks', 'GET /cooks', 'POST /cooks/{cookId}/stop'];
export const COOK_ITEM_ROUTE: CookItemRoute = 'GET /cooks/{cookId}';
export const COOK_CHART_ROUTE: CookChartRoute = 'GET /cooks/{cookId}/chart';
// HAR-145: POST /devices is removed; the stub, like the Functions host, answers
// it 404 NOT_FOUND.
export const DEVICE_ROUTES: DeviceRoute[] = [
  'POST /devices/claim',
  'GET /devices/{id}',
  'GET /devices',
  'PATCH /devices/{id}',
  'DELETE /devices/{id}',
];
export const TEMPERATURE_ROUTES: TemperatureRoute[] = [
  'GET /temperatures/current/{deviceId}',
  'GET /temperatures/history',
];
export const USER_ROUTES: UserRoute[] = ['PUT /users/me', 'GET /users/me'];
export const SIGNALR_ROUTES: SignalRRoute[] = ['POST /negotiate'];
export const RECIPE_ROUTES: RecipeRoute[] = [
  'POST /recipes',
  'GET /recipes/{id}',
  'GET /recipes',
  'PATCH /recipes/{id}',
  'DELETE /recipes/{id}',
];

/** A spec file cannot assign an imported binding: these set the harness's own. */
export function setStub(value: Stub | undefined): Stub | undefined {
  stub = value;
  return value;
}

export function setDeviceScriptsDir(value: string | undefined): string | undefined {
  deviceScriptsDir = value;
  return value;
}

export function setInProcessChildren(value: boolean): boolean {
  inProcessChildren = value;
  return value;
}

/** The stub the running test started: fails the test when it started none. */
export function currentStub(): Stub {
  if (stub === undefined)
    throw new Error('no stub started: call setStub(await startStub(...)) first');
  return stub;
}

/**
 * #749: one row of a group's own failures when one route breaks: the route, how many of the group's steps fail
 * when it answers 503, and how many when it omits the RU header.
 */
export type OwnFailures = readonly [route: StubRoute, on503: number, onMissingCharge: number];

/**
 * #749: runs `group` alone against the stub with each route broken in turn, and checks the group's own failures:
 * their count, and that each names the route. Each group's spec lists its own rows, so a new group adds its own
 * spec file and edits no other group's counts.
 */
export function itFailsOnItsOwnRoutes(
  group: ProofGroup,
  prefix: string,
  rows: readonly OwnFailures[]
): void {
  const own = (failures: readonly string[]): string[] =>
    failures.filter(line => line.startsWith(`FAIL ${prefix} ›`));

  it.each(rows)(
    `(b) ${prefix}: %s answering 503 fails %i of its steps, naming the route`,
    async (route, on503) => {
      const result = await runAgainstStub({ failRoute: { route, status: 503 } }, 'ok', [group]);

      expect(own(result.failures)).toHaveLength(on503);
      expect(result.failures).toEqual(own(result.failures));
      expect(result.exitCode === 0).toBe(on503 === 0);
      for (const failure of result.failures) {
        expect(failure).toMatch(new RegExp(`${escape(route)}( \\(peer\\))? → 503`));
      }
    }
  );

  it.each(rows)(
    `(c) ${prefix}: %s omitting the RU header fails the steps its row gives`,
    async (route, _on503, onMissingCharge) => {
      const result = await runAgainstStub({ omitChargeOn: route }, 'ok', [group]);

      expect(own(result.failures)).toHaveLength(onMissingCharge);
      expect(result.failures).toEqual(own(result.failures));
      for (const failure of result.failures) {
        expect(failure).toContain(route);
        expect(failure).toContain(`missing ${REQUEST_CHARGE_HEADER} header`);
      }
    }
  );
}
