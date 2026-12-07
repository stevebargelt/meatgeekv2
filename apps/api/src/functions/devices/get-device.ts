import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import { unauthenticatedResponse } from '../../shared/auth/principal';
import {
  correlationIdOf,
  defaultGetDevicesDeps,
  deviceNotFound,
  jsonResponse,
  serverError,
  type GetDevicesDeps,
} from './devices-http';
import { formatConnectionCounts, withConnections } from './device-connection';
import { formatLivenessCounts, withLiveness } from './device-liveness';

/**
 * HAR-20 (MG-80) — GET /devices/{id}: one device the caller owns, as a bare
 * Device. One point read (partition key = device id). A device that does not
 * exist and one owned by someone else both answer 404, so the response does not
 * reveal that a foreign device exists.
 *
 * HAR-143: the device carries `connection`, read from its IoT Hub twin. A twin
 * that cannot be read makes it `unknown`; it never fails the request.
 * #297: it also carries `liveness` (./device-liveness.ts).
 */
export async function getDeviceHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: GetDevicesDeps = defaultGetDevicesDeps
): Promise<HttpResponseInit> {
  context.log('Processing getDevice request');
  const correlationId = correlationIdOf(request, context);

  const principal = deps.resolvePrincipal(request);
  if (!principal.authenticated) {
    return unauthenticatedResponse(principal.reason, correlationId);
  }

  const deviceId = request.params['id'] ?? '';
  try {
    const ownership = await deps
      .getRepository()
      .getDeviceOwnership(principal.principal.userId, deviceId);
    context.log(`getDevice ${ownership.status} (requestCharge=${ownership.requestCharge} RU)`);
    if (ownership.status !== 'owned') {
      return deviceNotFound(correlationId, context, ownership.requestCharge);
    }
    const connected = await withConnections([ownership.device], () => deps.getDeviceTwin(), {
      label: 'getDevice',
      log: line => context.warn(line),
    });
    context.log(`getDevice connection ${formatConnectionCounts(connected.counts)}`);
    const live = await withLiveness(connected.devices, () => deps.getTemperatures(), deps.now());
    context.log(`getDevice liveness ${formatLivenessCounts(live.counts)}`);
    return jsonResponse(
      200,
      live.devices[0],
      correlationId,
      ownership.requestCharge + live.requestCharge
    );
  } catch (error) {
    return serverError('getDevice', 'Failed to retrieve device', error, correlationId, context);
  }
}
