import { useEffect, useState } from 'react';
import { useApi } from '../api/api-context';
import type { Device } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';

/** The caller's devices from GET /devices: still loading, read, or why not. */
export type DeviceList =
  | { status: 'loading' }
  | { status: 'loaded'; devices: Device[] }
  | { status: 'error'; problem: ApiProblem };

/** One GET /devices for the component's life (per api client). */
export function useDeviceList(): DeviceList {
  const api = useApi();
  const [list, setList] = useState<DeviceList>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    api
      .GET('/devices')
      .then(({ data, error, response }) => {
        if (!current) return;
        setList(
          data === undefined
            ? { status: 'error', problem: problemFromResponse(error, response) }
            : { status: 'loaded', devices: data.devices }
        );
      })
      .catch((err: unknown) => {
        if (current) setList({ status: 'error', problem: problemFromError(err) });
      });
    return () => {
      current = false;
    };
  }, [api]);
  return list;
}

/**
 * The devices of a DeviceList, for showing a device's name next to its id:
 * undefined while loading, empty if GET /devices failed (callers fall back to
 * the id).
 */
export function devicesForLabels(list: DeviceList): Device[] | undefined {
  if (list.status === 'loading') return undefined;
  return list.status === 'loaded' ? list.devices : [];
}

/** The caller's devices, for labels: see devicesForLabels. */
export function useDevices(): Device[] | undefined {
  return devicesForLabels(useDeviceList());
}

export function deviceLabel(deviceId: string, devices: Device[] | undefined): string {
  return devices?.find(device => device.id === deviceId)?.name ?? deviceId;
}
