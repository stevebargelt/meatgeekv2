import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi } from '../api/api-context';
import type { Device } from '../api/client';
import { StartCookForm } from './start-cook-form';
import type { DeviceList } from './use-devices';

/** Why the Cooks page's "Start a cook" is disabled; also its tooltip (#573). */
export const START_COOK_BLOCKED = {
  noDevices: 'Claim a Device to start a Cook',
  allBusy: 'Every Device has an Active Cook',
  devicesFailed: 'Could not read your Devices',
} as const;

/**
 * The device ids with an active cook, from one GET /cooks?status=active&limit=100
 * (the API's largest page). undefined while loading. null when they could not
 * all be read: the lookup failed, or the API reported more pages (`hasMore`),
 * so a busy device may be missing. Then every device is offered and the API's
 * 409 COOK_ALREADY_ACTIVE says which is busy, as on the Devices page.
 */
export function useCookingDeviceIds(): Set<string> | null | undefined {
  const api = useApi();
  const [ids, setIds] = useState<Set<string> | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    api
      .GET('/cooks', { params: { query: { status: 'active', limit: 100 } } })
      .then(({ data }) => {
        if (!current) return;
        setIds(data && !data.hasMore ? new Set(data.cooks.map(cook => cook.deviceId)) : null);
      })
      .catch(() => {
        if (current) setIds(null);
      });
    return () => {
      current = false;
    };
  }, [api]);
  return ids;
}

type Availability =
  | { kind: 'loading' }
  | { kind: 'blocked'; reason: (typeof START_COOK_BLOCKED)[keyof typeof START_COOK_BLOCKED] }
  | { kind: 'free'; devices: Device[] };

function availability(list: DeviceList, cooking: Set<string> | null | undefined): Availability {
  if (list.status === 'error') return { kind: 'blocked', reason: START_COOK_BLOCKED.devicesFailed };
  if (list.status === 'loading' || cooking === undefined) return { kind: 'loading' };
  if (list.devices.length === 0) return { kind: 'blocked', reason: START_COOK_BLOCKED.noDevices };
  const free = list.devices.filter(device => !cooking?.has(device.id));
  if (free.length === 0) return { kind: 'blocked', reason: START_COOK_BLOCKED.allBusy };
  return { kind: 'free', devices: free };
}

/**
 * The Cooks page's "Start a cook" (#573): the start form with a picker over the
 * Owner's devices that have no active cook. Disabled while the devices or the
 * active cooks load, and, with the reason as tooltip and note, when none is
 * free or the devices could not be read.
 */
export function StartCookEntry({ devices }: { devices: DeviceList }) {
  const cooking = useCookingDeviceIds();
  const [open, setOpen] = useState(false);
  const state = availability(devices, cooking);

  if (open && state.kind === 'free') {
    return <StartCookForm devices={state.devices} onClose={() => setOpen(false)} />;
  }
  const reason = state.kind === 'blocked' ? state.reason : undefined;
  return (
    <div className="start-cook">
      <button
        type="button"
        disabled={state.kind !== 'free'}
        title={reason}
        onClick={() => setOpen(true)}
      >
        Start a cook
      </button>
      {reason && (
        <p className="muted start-cook-note">
          {reason === START_COOK_BLOCKED.noDevices ? <Link to="/">{reason}</Link> : reason}
        </p>
      )}
    </div>
  );
}
