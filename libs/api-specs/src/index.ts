// The contract is ../spec/openapi.yaml. Its TypeScript types are imported from
// `@meatgeekv2/api-specs/types` (src/generated, written by
// `nx generate-types api-specs`). This entry point exports the contract's
// constants: values the spec publishes as a one-value schema.
import type { components } from './generated/types';

/**
 * #955: the Live window, in reading intervals (the spec's
 * `components.schemas.LiveWindowIntervals`). A Device is Live while its latest
 * Reading is at most this many reading intervals old. Its type is the spec's
 * one allowed value, so a change to the spec fails to compile here until this
 * line follows it; contract-tests/live-window.spec.ts fails when the spec
 * stops publishing it.
 */
export const LIVE_WINDOW_INTERVALS: components['schemas']['LiveWindowIntervals'] = 3;
