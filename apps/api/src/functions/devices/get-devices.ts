import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import { unauthenticatedResponse } from '../../shared/auth/principal';
import {
  correlationIdOf,
  defaultGetDevicesDeps,
  jsonResponse,
  serverError,
  type GetDevicesDeps,
} from './devices-http';
import { formatConnectionCounts, withConnections } from './device-connection';
import { formatLivenessCounts, withLiveness } from './device-liveness';

/**
 * HAR-20 (MG-80) — GET /devices: the authenticated caller's devices, read from
 * the devices container. `200 { devices: Device[] }`.
 *
 * The owner is the principal's `userId`. A `userId` query parameter or an
 * `x-user-id` header is ignored: neither can widen or redirect the list.
 *
 * HAR-143: each device carries `connection`, read from its IoT Hub twin (at
 * most 8 twin GETs at once). A twin that cannot be read makes that device
 * `unknown`; it never fails the list. The summary line carries counts only.
 * #806: the twin reads together get 3 s; a device whose read has not
 * answered by then is `unknown`. Each failed or timed-out read is one warning
 * with its device id and code.
 *
 * #297: each device also carries `liveness` (./device-liveness.ts): Live,
 * Online or Offline and its latest Reading's time, one Readings query per
 * device. Their RU are added to the list's.
 */
export async function getDevicesHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: GetDevicesDeps = defaultGetDevicesDeps
): Promise<HttpResponseInit> {
  context.log('Processing getDevices request');
  const correlationId = correlationIdOf(request, context);

  const principal = deps.resolvePrincipal(request);
  if (!principal.authenticated) {
    return unauthenticatedResponse(principal.reason, correlationId);
  }

  try {
    const { devices, requestCharge } = await deps
      .getRepository()
      .listDevicesByOwner(principal.principal.userId);
    context.log(`getDevices returned ${devices.length} (requestCharge=${requestCharge} RU)`);
    const connected = await withConnections(devices, () => deps.getDeviceTwin(), {
      label: 'getDevices',
      log: line => context.warn(line),
    });
    context.log(`getDevices connections ${formatConnectionCounts(connected.counts)}`);
    const live = await withLiveness(connected.devices, () => deps.getTemperatures(), deps.now());
    context.log(`getDevices liveness ${formatLivenessCounts(live.counts)}`);
    return jsonResponse(
      200,
      { devices: live.devices },
      correlationId,
      requestCharge + live.requestCharge
    );
  } catch (error) {
    return serverError('getDevices', 'Failed to retrieve devices', error, correlationId, context);
  }
}
