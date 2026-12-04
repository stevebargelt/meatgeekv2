/**
 * Every error code the API emits. Matches the `ErrorCode` enum in
 * libs/api-specs/spec/components/schemas/common.yaml; the drift check in
 * apps/api/src/contract/contract.spec.ts fails when the two differ.
 */
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'DEVICE_NOT_FOUND',
  'DEVICE_NOT_OWNED',
  'DEVICE_CONFLICT',
  'CLAIM_REFUSED',
  'CONCURRENT_UPDATE',
  'COOK_ALREADY_ACTIVE',
  'COOK_NOT_ACTIVE',
  'COOK_ACTIVE',
  'COOK_ID_REUSED',
  'NO_READINGS',
  'USER_NOT_FOUND',
  'RECIPE_NOT_FOUND',
  'DEVICE_TWIN_UPDATE_FAILED',
  'SIGNALR_UNAVAILABLE',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'TELEMETRY_UNAVAILABLE',
  'INTERNAL_SERVER_ERROR',
] as const;

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  responseTime?: number; // milliseconds
  error?: string;
  details?: Record<string, unknown>;
}
