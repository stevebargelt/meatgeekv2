import type { InvocationContext } from '@azure/functions';
import type { Cook, Cut, TargetTemperatures } from '@meatgeekv2/api-interfaces';
import type { Meter } from '@opentelemetry/api';

import { ApnsClient } from '../../shared/apns/apns-client';
import { CooksRepository, type StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import { FakeCooksContainer } from '../../shared/cosmos/fake-cooks-container.testing';
import { FakeDevicesContainer } from '../../shared/cosmos/fake-devices-container.testing';
import { PushTokensRepository } from '../../shared/cosmos/push-tokens-repository';
import {
  recordTargetsReachedHandler,
  type RecordTargetsReachedDeps,
} from './record-targets-reached';
import type { TemperatureUnit } from './temperature-unit';
import { TARGETS_RETRY } from './record-targets-reached';
import { storedCookRules } from './active-cook/active-cook';
import { FakeApnsTransport, RecordingMeter } from './notifications/fake-apns.testing';
import { ACTIVITY_RESTART_AFTER_MS, lockScreenActivity } from './lock-screen/lock-screen-activity';
import { notifyOwner, type NotificationDeps } from './notifications/notifications';

/**
 * The reading-batch handler of the target rule and its alerts, driven the way
 * the Functions host drives the Event Hub trigger: a batch of bodies, with each
 * event's hub-stamped device id and enqueued time in `triggerMetadata`. Cooks
 * live in a fake cooks container, phones in a fake users container, Apple is a
 * fake APNs transport behind the real client, and the clock is a variable the
 * test moves. Nothing reads the wall clock.
 */

export const OWNER = 'owner-a';
export const DEVICE = 'smoker-a';
export const COOK = 'cook-1';

const START_MS = Date.UTC(2026, 10, 25, 18, 0, 0);

/** Reading n is stamped 5 s after reading n-1, as the device sends them. */
export function at(n: number): string {
  return new Date(START_MS + n * 5_000).toISOString();
}

export interface Reading {
  n: number;
  smokerTemp?: number;
  food1Temp?: number;
  food2Temp?: number;
  cookId?: string;
  deviceId?: string;
}

/** One value an invocation set on an output binding. */
export interface Output {
  readonly binding: unknown;
  readonly value: unknown;
}

const outputsByContext = new WeakMap<InvocationContext, Output[]>();

/**
 * The batch as the host hands it in. `retryCount` is the host's retry number
 * (TARGETS_RETRY): 0 for the first attempt, as the host sets it.
 */
export function batchOf(
  readings: Reading[],
  retryCount = 0
): { events: unknown[]; context: InvocationContext } {
  const logs: string[] = [];
  const outputs: Output[] = [];
  const context = {
    invocationId: 'targets-inv',
    retryContext: { retryCount, maxRetryCount: TARGETS_RETRY.maxRetryCount },
    triggerMetadata: {
      systemPropertiesArray: readings.map(r => ({
        'iothub-connection-device-id': r.deviceId ?? DEVICE,
        'iothub-enqueuedtime': at(r.n),
      })),
      enqueuedTimeUtcArray: readings.map(r => at(r.n)),
    },
    log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    warn: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    extraOutputs: { set: (binding: unknown, value: unknown) => outputs.push({ binding, value }) },
    logs,
  } as unknown as InvocationContext;
  outputsByContext.set(context, outputs);
  const events = readings.map(({ n, cookId, deviceId: _deviceId, ...temps }) => ({
    timestamp: at(n),
    cookId: cookId === undefined ? COOK : cookId,
    ...temps,
  }));
  return { events, context };
}

export function logsOf(context: InvocationContext): string[] {
  return (context as unknown as { logs: string[] }).logs;
}

/** What the invocation set on its output bindings, in order (#734). */
export function outputsOf(context: InvocationContext): Output[] {
  return outputsByContext.get(context) ?? [];
}

export class Harness {
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer(), storedCookRules);
  readonly usersContainer = new FakeDevicesContainer();
  /** The fake clock: the time an alert is sent. Starts at reading 0. */
  now = new Date(at(0));
  readonly pushTokens = new PushTokensRepository(this.usersContainer.asContainer(), () => this.now);
  readonly apple = new FakeApnsTransport();
  /** #250: Apple as the lock-screen activity's broadcast channels see it. */
  readonly lockScreen = new FakeApnsTransport();
  readonly meter = new RecordingMeter();
  unit: TemperatureUnit = 'fahrenheit';
  /** The handler each batch goes to; a test may swap in a freshly loaded one. */
  handler: typeof recordTargetsReachedHandler = recordTargetsReachedHandler;
  /** #705: the Notifications module's own deps: the phones, Apple, the unit, the clock. */
  readonly notificationDeps: NotificationDeps = {
    getPushTokens: () => this.pushTokens,
    getApns: () =>
      new ApnsClient({
        transport: this.apple,
        tokens: { get: async () => 'provider.jwt.token' },
        host: 'api.sandbox.push.apple.com',
        bundleId: 'com.meatgeek.ios',
      }),
    temperatureUnitOf: async () => this.unit,
    now: () => this.now,
    meter: this.meter.asMeter(),
  };
  /** #250: thrown in place of the lock-screen APNs client (settings missing). */
  activityApnsError: Error | undefined;
  /** The lock-screen unit lookup; a test may make it fail. */
  activityUnitOf: () => Promise<TemperatureUnit> = async () => this.unit;
  /** #250: the APNs client over the lock-screen transport. */
  activityApns(): ApnsClient {
    if (this.activityApnsError) throw this.activityApnsError;
    return new ApnsClient({
      transport: this.lockScreen,
      tokens: { get: async () => 'provider.jwt.token' },
      host: 'api.sandbox.push.apple.com',
      bundleId: 'com.meatgeek.ios',
    });
  }
  /** #830: the real Lock-screen Activity module over the harness's fakes. */
  readonly deps: RecordTargetsReachedDeps = {
    ownerOf: async deviceId => (deviceId === DEVICE ? OWNER : undefined),
    getRepository: () => this.repository,
    notifyOwner: request => notifyOwner(request, this.notificationDeps),
    lockScreen: logger =>
      lockScreenActivity({
        getApns: () => this.activityApns(),
        listPushTokens: async userId => (await this.pushTokens.listTokens(userId)).tokens,
        temperatureUnitOf: () => this.activityUnitOf(),
        getStoredCook: (userId, cookId) => this.repository.getStoredCook(userId, cookId),
        restartAfterMs: () => ACTIVITY_RESTART_AFTER_MS,
        now: () => this.now,
        logger,
      }),
    now: () => this.now,
  };

  startCook(targetTemps: TargetTemperatures, status: Cook['status'] = 'active'): void {
    this.container.seed({
      id: COOK,
      userId: OWNER,
      deviceId: DEVICE,
      name: 'Brisket',
      status,
      startTime: at(0),
      targetTemps: { ...targetTemps },
    });
    this.container.seedLock(OWNER, DEVICE, COOK);
  }

  /** #355: a running cook whose Cuts are stored on it (no probe targets). */
  startCookWithCuts(cuts: Cut[], targetTemps: TargetTemperatures = {}): void {
    this.container.seed({
      id: COOK,
      userId: OWNER,
      deviceId: DEVICE,
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { ...targetTemps },
      cuts,
    } as never);
    this.container.seedLock(OWNER, DEVICE, COOK);
  }

  async registerPhone(token: string, userId = OWNER): Promise<void> {
    await this.pushTokens.register(userId, token);
  }

  async phoneIds(userId = OWNER): Promise<string[]> {
    return (await this.pushTokens.listSummaries(userId)).tokens.map(t => t.id);
  }

  /**
   * Each call is one batch, as one trigger invocation. The clock is set to the
   * newest reading's time first: in normal running a batch arrives the moment
   * its readings are taken.
   */
  async send(...readings: Reading[]): Promise<InvocationContext> {
    const newest = Math.max(...readings.map(r => r.n));
    if (Date.parse(at(newest)) > this.now.getTime()) {
      this.now = new Date(at(newest));
    }
    return this.sendAsIs(...readings);
  }

  /** One batch, with the clock left where the test put it. */
  async sendAsIs(...readings: Reading[]): Promise<InvocationContext> {
    const { events, context } = batchOf(readings);
    await this.handler(events, context, this.deps);
    return context;
  }

  async returnedCook(): Promise<Cook> {
    const { cook } = await this.repository.getCook(OWNER, COOK);
    if (!cook) {
      throw new Error('cook missing');
    }
    return cook;
  }

  /** The cook as returned, with the stored reach marks (`targetsReached`,
   *  stored and no longer returned since #362) so specs can read them. */
  async cook(): Promise<Cook & Pick<StoredCookDocument, 'targetsReached'>> {
    const cook = await this.returnedCook();
    const stored = this.container.peek(OWNER, COOK) as unknown as StoredCookDocument;
    return stored.targetsReached === undefined
      ? cook
      : { ...cook, targetsReached: stored.targetsReached };
  }
}

export const noopMeter = {
  createHistogram: () => ({ record: () => undefined }),
} as unknown as Meter;
