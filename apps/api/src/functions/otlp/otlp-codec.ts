import type { MetricsRequest, TracesRequest } from './otlp-scrub';

/**
 * #595: OTLP/HTTP protobuf in and out. The decoder is the static protobufjs
 * code @opentelemetry/otlp-transformer ships for the OTLP v1 protos; its types
 * are not exported, so the two messages used here are typed by what the
 * scrubber reads.
 *
 * Decoding drops any field this version of the protos does not know (a newer
 * OTLP addition, or bytes a client made up), so only known fields are
 * forwarded.
 */
interface MessageCodec<T> {
  decode(bytes: Uint8Array): T;
  /** Takes a decoded message or a plain object of the same shape. */
  encode(message: T | object): { finish(): Uint8Array };
}

interface GeneratedRoot {
  opentelemetry: {
    proto: {
      collector: {
        trace: { v1: { ExportTraceServiceRequest: MessageCodec<TracesRequest> } };
        metrics: { v1: { ExportMetricsServiceRequest: MessageCodec<MetricsRequest> } };
      };
    };
  };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const root = require('@opentelemetry/otlp-transformer/build/src/generated/root') as GeneratedRoot;

export const tracesCodec = root.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;
export const metricsCodec =
  root.opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest;
