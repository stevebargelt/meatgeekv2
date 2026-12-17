import { useEffect, useState } from 'react';
import { useApi } from '../api/api-context';
import type { Cook, Device } from '../api/client';
import { callApi, callList } from '../api/outcome';
import type { ApiProblem } from '../api/problem';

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
    void callApi(() => api.GET('/devices')).then(outcome => {
      if (!current) return;
      setList(
        outcome.ok
          ? { status: 'loaded', devices: outcome.data.devices }
          : { status: 'error', problem: outcome.problem }
      );
    });
    return () => {
      current = false;
    };
  }, [api]);
  return list;
}

/**
 * The caller's Active Cooks, one per Device at most. `incomplete` when the
 * API has more than one page of them: a Device not on the first page may be
 * busy, so every Device is offered and the API's 409 COOK_ALREADY_ACTIVE says
 * which is (#904). `failed` hands the caller the Problem, a sign-in redirect
 * included; the caller may choose to show nothing.
 */
export type ActiveCooks =
  | { status: 'loading' }
  | { status: 'read'; byDevice: Map<string, Cook> }
  | { status: 'incomplete' }
  | { status: 'failed'; problem: ApiProblem };

/**
 * One GET /cooks?status=active&limit=100 (the API's largest page) for the
 * component's life (per api client). The Devices page and Start Cook both
 * read the Active Cooks through it, so they agree on which Device is busy.
 */
export function useActiveCooks(): ActiveCooks {
  const api = useApi();
  const [cooks, setCooks] = useState<ActiveCooks>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    void callList(
      () => api.GET('/cooks', { params: { query: { status: 'active', limit: 100 } } }),
      page => page.cooks
    ).then(outcome => {
      if (!current) return;
      if (!outcome.ok) setCooks({ status: 'failed', problem: outcome.problem });
      else if (!outcome.data.complete) setCooks({ status: 'incomplete' });
      else {
        const byDevice = new Map(outcome.data.items.map(cook => [cook.deviceId, cook]));
        setCooks({ status: 'read', byDevice });
      }
    });
    return () => {
      current = false;
    };
  }, [api]);
  return cooks;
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
function useDevices(): Device[] | undefined {
  return devicesForLabels(useDeviceList());
}

export function deviceLabel(deviceId: string, devices: Device[] | undefined): string {
  return devices?.find(device => device.id === deviceId)?.name ?? deviceId;
}
