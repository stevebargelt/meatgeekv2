import type { ApnsTransport } from './apns-transport';
import type { ProviderTokenCache } from './provider-token';
import {
  defaultMetricsDeps,
  recordApnsPush,
  startTimer,
  type ApnsDelivery,
  type MetricsDeps,
} from '../telemetry/metrics';

/**
 * #243 — sends one push through the transport seam with a fresh-enough provider
 * token. It reports Apple's status and reason and nothing else: the provider
 * token never appears in a result or an error.
 *
 * #578: each push (`send`, `startActivity`, `broadcast`) is counted and timed
 * as `meatgeek.apns.*` (see shared/telemetry/metrics.ts), tagged accepted,
 * rejected (with Apple's reason and status) or error. Channel management is
 * not a push and is not counted. No token or channel id is in an attribute.
 */

export interface PushRequest {
  readonly deviceToken: string;
  readonly payload: unknown;
  readonly pushType: 'alert' | 'background' | 'liveactivity';
  /** Overrides the topic (live activities use `<bundle>.push-type.liveactivity`). */
  readonly topic?: string;
  readonly priority?: 5 | 10;
}

export interface PushResult {
  readonly accepted: boolean;
  readonly status: number;
  /** Apple's `reason` on a refusal, e.g. `BadDeviceToken`. */
  readonly reason?: string;
  readonly apnsId?: string;
}

/** #329: Apple's answer to a channel create; `channelId` only when one was made. */
export interface ChannelCreateResult {
  readonly channelId?: string;
  readonly status: number;
  readonly reason?: string;
}

/** #329: Apple's answer to a channel delete. */
export interface ChannelDeleteResult {
  readonly deleted: boolean;
  readonly status: number;
  readonly reason?: string;
}

export interface ApnsClientOptions {
  readonly transport: ApnsTransport;
  readonly tokens: Pick<ProviderTokenCache, 'get'>;
  readonly host: string;
  readonly bundleId: string;
  /** #578: where pushes are counted and timed; the global meter when absent. */
  readonly metrics?: MetricsDeps;
}

/** #250: a Live Activity update or end sent to every activity subscribed to a broadcast channel. */
export interface BroadcastRequest {
  readonly channelId: string;
  readonly payload: unknown;
  readonly priority: 5 | 10;
}

/**
 * The broadcast channel management host for a push host: the sandbox's for
 * `api.sandbox.push.apple.com`, production's otherwise (Apple's "Sending
 * channel management requests to APNs").
 */
export function channelManagementAuthority(host: string): string {
  return host.includes('sandbox')
    ? 'https://api-manage-broadcast.sandbox.push.apple.com:2195'
    : 'https://api-manage-broadcast.push.apple.com:2196';
}

export class ApnsClient {
  constructor(private readonly options: ApnsClientOptions) {}

  /** One push to one phone, counted and timed (#578). */
  async send(push: PushRequest): Promise<PushResult> {
    return this.measured({ delivery: 'device', pushType: push.pushType }, () =>
      this.sendToDevice(push)
    );
  }

  /**
   * The APNs health check's push to a made-up token (#243): sent like
   * {@link send}, but not counted, so Apple's expected `BadDeviceToken` never
   * shows as a rejected push in `meatgeek.apns.*` (#578).
   */
  async probe(push: PushRequest): Promise<PushResult> {
    return this.sendToDevice(push);
  }

  private async sendToDevice(push: PushRequest): Promise<PushResult> {
    const token = await this.options.tokens.get();
    const response = await this.options.transport.send({
      authority: `https://${this.options.host}`,
      deviceToken: push.deviceToken,
      headers: {
        authorization: `bearer ${token}`,
        'apns-topic': push.topic ?? this.options.bundleId,
        'apns-push-type': push.pushType,
        'apns-priority': String(push.priority ?? 10),
        'content-type': 'application/json',
      },
      body: JSON.stringify(push.payload),
    });
    const reason = parseReason(response.body);
    return {
      accepted: response.status === 200,
      status: response.status,
      ...(reason ? { reason } : {}),
      ...(response.apnsId ? { apnsId: response.apnsId } : {}),
    };
  }

  /**
   * #251: starts a Live Activity on a phone with its push-to-start token, on
   * the `<bundle>.push-type.liveactivity` topic at high priority.
   */
  async startActivity(startToken: string, payload: unknown): Promise<PushResult> {
    return this.send({
      deviceToken: startToken,
      payload,
      pushType: 'liveactivity',
      topic: `${this.options.bundleId}.push-type.liveactivity`,
      priority: 10,
    });
  }

  /**
   * #250: creates a broadcast channel for Live Activity pushes, with no
   * message storage (a missed update is replaced by the next one). Answers
   * Apple's status and reason, with the channel id when Apple created one (#329).
   */
  async createChannel(): Promise<ChannelCreateResult> {
    const token = await this.options.tokens.get();
    const response = await this.options.transport.send({
      authority: channelManagementAuthority(this.options.host),
      deviceToken: '',
      path: `/1/apps/${this.options.bundleId}/channels`,
      headers: { authorization: `bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ 'message-storage-policy': 0, 'push-type': 'LiveActivity' }),
    });
    const channelId =
      response.status === 201 || response.status === 200 ? response.channelId : undefined;
    const reason = parseReason(response.body);
    return {
      status: response.status,
      ...(channelId !== undefined ? { channelId } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * #250: deletes a broadcast channel. `deleted` when Apple deleted it or no
   * longer has it; Apple's status and reason either way (#329).
   */
  async deleteChannel(channelId: string): Promise<ChannelDeleteResult> {
    const token = await this.options.tokens.get();
    const response = await this.options.transport.send({
      authority: channelManagementAuthority(this.options.host),
      deviceToken: '',
      path: `/1/apps/${this.options.bundleId}/channels`,
      method: 'DELETE',
      headers: { authorization: `bearer ${token}`, 'apns-channel-id': channelId },
      body: '',
    });
    const reason = parseReason(response.body);
    return {
      deleted: response.status === 204 || response.status === 200 || response.status === 404,
      status: response.status,
      ...(reason ? { reason } : {}),
    };
  }

  /** #250: sends a Live Activity push to every activity subscribed to the channel. */
  async broadcast(push: BroadcastRequest): Promise<PushResult> {
    return this.measured({ delivery: 'broadcast', pushType: 'liveactivity' }, () =>
      this.sendBroadcast(push)
    );
  }

  private async sendBroadcast(push: BroadcastRequest): Promise<PushResult> {
    const token = await this.options.tokens.get();
    const response = await this.options.transport.send({
      authority: `https://${this.options.host}`,
      deviceToken: '',
      path: `/4/broadcasts/apps/${this.options.bundleId}`,
      headers: {
        authorization: `bearer ${token}`,
        'apns-channel-id': push.channelId,
        'apns-push-type': 'liveactivity',
        'apns-priority': String(push.priority),
        'content-type': 'application/json',
      },
      body: JSON.stringify(push.payload),
    });
    const reason = parseReason(response.body);
    return {
      accepted: response.status === 200,
      status: response.status,
      ...(reason ? { reason } : {}),
      ...(response.apnsId ? { apnsId: response.apnsId } : {}),
    };
  }

  /** Runs one push and records its outcome; the result or error passes through. */
  private async measured(
    push: { readonly delivery: ApnsDelivery; readonly pushType: PushRequest['pushType'] },
    run: () => Promise<PushResult>
  ): Promise<PushResult> {
    const metrics = this.options.metrics ?? defaultMetricsDeps;
    const startedAt = startTimer(metrics);
    let result: PushResult;
    try {
      result = await run();
    } catch (error) {
      recordApnsPush(metrics, startedAt, push, { outcome: 'error' });
      throw error;
    }
    recordApnsPush(
      metrics,
      startedAt,
      push,
      result.accepted
        ? { outcome: 'accepted' }
        : { outcome: 'rejected', status: result.status, reason: result.reason }
    );
    return result;
  }
}

/** The {@link ApnsClient} methods the lock-screen activity uses (#250). */
export type ActivityChannels = Pick<ApnsClient, 'createChannel' | 'broadcast' | 'deleteChannel'>;

function parseReason(body: string): string | undefined {
  try {
    const reason = (JSON.parse(body) as { reason?: unknown }).reason;
    return typeof reason === 'string' && /^[A-Za-z]{1,64}$/.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}
