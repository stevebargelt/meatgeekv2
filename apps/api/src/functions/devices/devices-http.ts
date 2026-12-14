import type { HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  principalFromRequest,
  type HeaderReader,
  type PrincipalResult,
} from '../../shared/auth/principal';
import {
  getDevicesRepository,
  type DevicesRepository,
} from '../../shared/cosmos/devices-repository';
import { getDeviceTwinClient, type DeviceTwinPort } from '../../shared/iothub/device-twin';
import { getTemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import { errorBody, jsonResponse } from '../../shared/http/json-http';
import type { LatestReadingPort } from './device-liveness';

export {
  correlationIdOf,
  errorBody,
  jsonResponse,
  readJsonBody,
  serverError,
  validationError,
} from '../../shared/http/json-http';

/**
 * HAR-20 (MG-80) — what the devices handlers share: their injection seam
 * and their response shapes. The shapes every route shares live in
 * ../../shared/http/json-http.ts (#950) and are re-exported here.
 *
 * Identity comes only from the Easy Auth principal. No handler reads a `userId`
 * query parameter, an `x-user-id` header, or a body field for it.
 *
 * Every response that reached Cosmos carries `x-meatgeek-request-charge`. A
 * failure becomes a 500 with fixed text; the log line carries a fixed code or a
 * numeric status, never Cosmos error text, a name from configuration, or claims.
 */

/** The repository surface the handlers use. */
type DevicesRepositoryPort = Pick<
  DevicesRepository,
  'listDevicesByOwner' | 'getDeviceOwnership' | 'updateDevice' | 'deleteDevice'
>;

/** Injection seam. Production wires Easy Auth and the adapter-backed
 *  repository; tests pass fakes. The getters run inside the invocation, so a
 *  missing setting fails that request (as a sanitized 500), not the module
 *  import. */
export interface DevicesHandlerDeps {
  resolvePrincipal(request: HeaderReader): PrincipalResult;
  getRepository(): DevicesRepositoryPort;
  /** The IoT Hub twin client: the GETs read each device's connection from
   *  it (HAR-143), DELETE releases the device through it (HAR-136). */
  getDeviceTwin(): DeviceTwinPort;
}

export const defaultDevicesDeps: DevicesHandlerDeps = {
  resolvePrincipal: principalFromRequest,
  getRepository: getDevicesRepository,
  getDeviceTwin: getDeviceTwinClient,
};

/** #297: what GET /devices and GET /devices/{id} also need to work out each
 *  Device's `liveness`: its latest Reading, and the server's clock. */
export interface GetDevicesDeps extends DevicesHandlerDeps {
  getTemperatures(): LatestReadingPort;
  now(): Date;
}

export const defaultGetDevicesDeps: GetDevicesDeps = {
  ...defaultDevicesDeps,
  getTemperatures: getTemperaturesRepository,
  now: () => new Date(),
};

/** 404 for a device that is unknown OR owned by someone else; the two are
 *  indistinguishable on purpose. */
export function deviceNotFound(
  correlationId: string,
  context: InvocationContext,
  requestCharge: number
): HttpResponseInit {
  return jsonResponse(
    404,
    errorBody('NOT_FOUND', 'Device not found', context),
    correlationId,
    requestCharge
  );
}

/** Fixed 409 text for a taken id or name; it never says which. */
export function deviceConflict(
  correlationId: string,
  context: InvocationContext,
  requestCharge: number
): HttpResponseInit {
  return jsonResponse(
    409,
    errorBody('DEVICE_CONFLICT', 'A device with this id or name already exists.', context),
    correlationId,
    requestCharge
  );
}
