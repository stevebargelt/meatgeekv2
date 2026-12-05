import type { Meter } from '@opentelemetry/api';

import type { ApnsRequest, ApnsResponse, ApnsTransport } from '../../../shared/apns/apns-transport';

/**
 * #705 — Apple as a test sees it: a fake APNs transport behind the real
 * `ApnsClient`, a meter that records what it is given, and made-up phone
 * tokens. Nothing reads the wall clock.
 */

/** Apple's answer to one push, or `'no-answer'` for a network failure. */
export type FakeAnswer = { status: number; reason?: string } | 'no-answer';

/** Stands in for Apple: records every request and answers from a per-token rule. */
export class FakeApnsTransport implements ApnsTransport {
  readonly sent: ApnsRequest[] = [];
  /** The answer for a device token; 200 unless set. */
  answers = new Map<string, FakeAnswer>();
  /** Runs as each push is answered (to move the clock, for instance). */
  onSend?: (request: ApnsRequest) => void;

  /** #250: Apple's answer to a broadcast (a lock-screen activity push); 200 unless set. */
  broadcastAnswer: FakeAnswer = { status: 200 };
  /** #250: whether Apple creates a broadcast channel when asked. */
  createsChannels = true;
  private channels = 0;

  async send(request: ApnsRequest): Promise<ApnsResponse> {
    this.sent.push(request);
    this.onSend?.(request);
    if (request.path?.endsWith('/channels')) {
      if (request.method === 'DELETE') {
        return { status: 204, body: '' };
      }
      if (!this.createsChannels) {
        return { status: 500, body: '' };
      }
      this.channels += 1;
      return { status: 201, channelId: `channel-${this.channels}`, body: '' };
    }
    if (request.path?.startsWith('/4/broadcasts/')) {
      const answer = this.broadcastAnswer;
      if (answer === 'no-answer') {
        throw new Error('connect ECONNRESET');
      }
      return {
        status: answer.status,
        body: answer.reason ? JSON.stringify({ reason: answer.reason }) : '',
      };
    }
    const answer = this.answers.get(request.deviceToken) ?? { status: 200 };
    if (answer === 'no-answer') {
      throw new Error(`connect ECONNRESET ${request.deviceToken}`);
    }
    return {
      status: answer.status,
      apnsId: 'apns-id',
      body: answer.reason ? JSON.stringify({ reason: answer.reason }) : '',
    };
  }

  /** The alerts sent, as the phone would show them. */
  alerts(): Array<{ token: string; title: string; body: string; thread: string; cookId: string }> {
    return this.sent.map(request => {
      const payload: {
        aps: { alert: { title: string; body: string }; 'thread-id': string };
        cookId: string;
      } = JSON.parse(request.body);
      return {
        token: request.deviceToken,
        title: payload.aps.alert.title,
        body: payload.aps.alert.body,
        thread: payload.aps['thread-id'],
        cookId: payload.cookId,
      };
    });
  }

  titles(): string[] {
    return this.alerts().map(a => a.title);
  }
}

export class RecordingMeter {
  readonly records: Array<{ name: string; value: number; attributes: unknown }> = [];
  /** Each histogram created, with the options it was created with. */
  readonly histograms: Array<{ name: string; options: unknown }> = [];
  asMeter(): Pick<Meter, 'createHistogram'> {
    return {
      createHistogram: (name: string, options?: unknown) => {
        this.histograms.push({ name, options });
        return {
          record: (value: number, attributes?: unknown) => {
            this.records.push({ name, value, attributes: attributes ?? {} });
          },
        };
      },
    };
  }
}

/** A phone's made-up APNs token: 64 hex characters. */
export function phoneToken(n: number): string {
  return n.toString(16).padStart(2, '0').repeat(32);
}
