import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useApi } from '../api/api-context';
import type { Device, StartCookRequest } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';
import { ProblemMessage, ProblemText } from '../api/problem-message';
import { validateLabel } from '../devices/validation';
import { deviceUnit, unitSymbol } from '../live/format';
import { CutsEditor } from './start-cook-cuts';
import {
  EMPTY_START_COOK,
  cutProblemKey,
  toStartCookRequest,
  validateStartCook,
  type StartCookErrors,
  type StartCookInput,
} from './validation';

type Outcome =
  | { kind: 'problem'; problem: ApiProblem }
  | { kind: 'already-active'; problem: ApiProblem; activeCookId: string }
  | { kind: 'twin-failed'; problem: ApiProblem; body: StartCookRequest };

type CookField = Exclude<keyof StartCookInput, 'cuts'>;

const FIELDS: { key: CookField; label: string; optional?: boolean; numeric?: boolean }[] = [
  { key: 'name', label: 'Name' },
  { key: 'smokerTarget', label: 'Smoker target', optional: true, numeric: true },
];

/** What a picker option says after an Offline device's name. */
export const OFFLINE_MARK = ' (Offline)';

/** The picker's error when no device is chosen. */
export const CHOOSE_DEVICE = 'Choose a Device.';

/**
 * Where the cook starts: one fixed device (its row on the Devices page), or a
 * picker over `devices` (the Cooks page's free devices, #573). The picker
 * preselects the only device when there is exactly one.
 */
export type StartCookTarget = { device: Device } | { devices: Device[] };

/**
 * Starts a cook on one device. The cook id is generated once, when the form
 * mounts (one start intent), and sent on every submit and retry of it: it is
 * the API's idempotency key. Closing the form unmounts it, so reopening is a
 * new intent with a new id.
 */
export function StartCookForm({ onClose, ...target }: StartCookTarget & { onClose: () => void }) {
  const api = useApi();
  const navigate = useNavigate();
  const [cookId] = useState(() => crypto.randomUUID());
  const picker = 'devices' in target ? target.devices : undefined;
  const fixed = 'device' in target ? target.device : undefined;
  const [deviceId, setDeviceId] = useState(
    () => fixed?.id ?? (picker?.length === 1 ? picker[0].id : '')
  );
  const [deviceError, setDeviceError] = useState<string | undefined>(undefined);
  const [input, setInput] = useState<StartCookInput>(EMPTY_START_COOK);
  const [fieldErrors, setFieldErrors] = useState<StartCookErrors>({});
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [sending, setSending] = useState(false);
  const device = fixed ?? picker?.find(d => d.id === deviceId);
  // A picker with no device chosen has no unit, so it asks for no temperature (#649).
  const unit = device === undefined ? undefined : deviceUnit(device);

  async function send(body: StartCookRequest) {
    setSending(true);
    try {
      const { data, error, response } = await api.POST('/cooks', { body });
      if (data !== undefined) {
        navigate(`/cooks/${encodeURIComponent(body.id)}`);
        return;
      }
      const problem = problemFromResponse(error, response);
      const activeCookId = stringField(error, 'activeCookId');
      const cutKey =
        response.status === 400 && problem.code === 'VALIDATION_ERROR'
          ? cutProblemKey(problem.message, body.cuts ?? [])
          : undefined;
      if (cutKey) {
        // A 400 about a Cut shows next to its field, in place of any earlier outcome.
        setOutcome(null);
        setFieldErrors({ [cutKey]: problem.message });
        return;
      }
      if (response.status === 409 && problem.code === 'COOK_ALREADY_ACTIVE' && activeCookId) {
        setOutcome({ kind: 'already-active', problem, activeCookId });
      } else if (response.status === 503 && problem.code === 'DEVICE_TWIN_UPDATE_FAILED') {
        setOutcome({ kind: 'twin-failed', problem, body });
      } else {
        setOutcome({ kind: 'problem', problem });
      }
    } catch (err) {
      setOutcome({ kind: 'problem', problem: problemFromError(err) });
    } finally {
      setSending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const nameError = validateLabel('Name', input.name);
    const errors =
      unit !== undefined ? validateStartCook(input, unit) : nameError ? { name: nameError } : {};
    setFieldErrors(errors);
    const noDevice = unit === undefined ? CHOOSE_DEVICE : undefined;
    setDeviceError(noDevice);
    if (Object.keys(errors).length > 0 || unit === undefined) return;
    void send(toStartCookRequest(cookId, deviceId, input, unit));
  }

  const title = fixed ? `Start a cook on ${fixed.name}` : 'Start a cook';

  return (
    <form className="card start-cook-form" onSubmit={submit} noValidate aria-label={title}>
      <h2>{title}</h2>
      <div className="field-grid">
        {picker && (
          <label className="field">
            <span>Device</span>
            <select
              name="deviceId"
              value={deviceId}
              onChange={e => setDeviceId(e.target.value)}
              aria-invalid={deviceError ? true : undefined}
            >
              {picker.length !== 1 && <option value="">Choose a device</option>}
              {picker.map(device => (
                <option key={device.id} value={device.id}>
                  {`${device.name}${device.connection?.state === 'disconnected' ? OFFLINE_MARK : ''}`}
                </option>
              ))}
            </select>
            {deviceError && <span className="field-error">{deviceError}</span>}
          </label>
        )}
        {FIELDS.filter(({ numeric }) => !numeric || unit !== undefined).map(
          ({ key, label, optional, numeric }) => (
            <label key={key} className="field">
              <span>
                {numeric && unit !== undefined ? `${label} (${unitSymbol(unit)})` : label}
                {optional && <span className="muted"> (optional)</span>}
              </span>
              <input
                name={key}
                value={input[key]}
                inputMode={numeric ? 'decimal' : undefined}
                onChange={e => setInput({ ...input, [key]: e.target.value })}
                aria-invalid={fieldErrors[key] ? true : undefined}
              />
              {fieldErrors[key] && <span className="field-error">{fieldErrors[key]}</span>}
            </label>
          )
        )}
      </div>
      {unit === undefined ? (
        <p className="muted">Choose a Device to set temperatures.</p>
      ) : (
        <CutsEditor
          cuts={input.cuts}
          unit={unit}
          errors={fieldErrors}
          onChange={cuts => setInput({ ...input, cuts })}
        />
      )}

      {outcome?.kind === 'already-active' && (
        <div className="problem" role="alert">
          This device already has an active cook.{' '}
          <Link to={`/cooks/${encodeURIComponent(outcome.activeCookId)}`}>
            Open the active cook
          </Link>
        </div>
      )}
      {outcome?.kind === 'twin-failed' && (
        <div className="notice" role="alert">
          <p>
            The cook was saved, but the device was not told about it. Retry to tell the device.{' '}
            <Link to={`/cooks/${encodeURIComponent(outcome.body.id)}`}>Open the cook</Link>
          </p>
          <p className="problem">
            <ProblemText problem={outcome.problem} />
          </p>
          <button type="button" disabled={sending} onClick={() => void send(outcome.body)}>
            {sending ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}
      {outcome?.kind === 'problem' && <ProblemMessage problem={outcome.problem} />}

      <div className="actions">
        <button type="submit" disabled={sending}>
          {sending ? 'Starting…' : 'Start'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function stringField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
