import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useApi } from '../api/api-context';
import type { Cook, Device } from '../api/client';
import { callApi } from '../api/outcome';
import type { ApiProblem } from '../api/problem';
import { ProblemMessage } from '../api/problem-message';
import { StartCookForm } from '../cooks/start-cook-form';
import { connectionText } from './connection';
import { validateLabel } from './validation';

interface DeviceRowProps {
  device: Device;
  /** When the list was read (epoch ms, from the page's clock); the latest
   *  Reading's age (#297) is relative to it. */
  now: number;
  /** The device's active cook, from the page's one GET /cooks?status=active. */
  activeCook?: Cook;
  /** Re-reads the list after a successful rename. */
  onChanged: () => void;
  /** The device was released (204): the page drops it from the list. */
  onReleased: (deviceId: string) => void;
  /** The device has gone (404): the page says so and re-reads the list. */
  onNotFound: (problem: ApiProblem) => void;
}

/** Columns in the device table; the start-cook and release rows span them all. */
const DEVICE_COLUMNS = 6;

export function DeviceRow({
  device,
  now,
  activeCook,
  onChanged,
  onReleased,
  onNotFound,
}: DeviceRowProps) {
  const api = useApi();
  const [editing, setEditing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [name, setName] = useState(device.name);
  const [problem, setProblem] = useState<ApiProblem | null>(null);
  const [saving, setSaving] = useState(false);
  // `retrying`: Retry after a twin failure resends the release, with no confirm step.
  const [release, setRelease] = useState<'idle' | 'confirming' | 'releasing' | 'retrying'>('idle');
  const [releaseProblem, setReleaseProblem] = useState<ApiProblem | null>(null);

  function startEditing() {
    setName(device.name);
    setProblem(null);
    setEditing(true);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const invalid = validateLabel('Name', name);
    if (invalid) {
      setProblem({ message: invalid });
      return;
    }
    setProblem(null);
    setSaving(true);
    const outcome = await callApi(() =>
      api.PATCH('/devices/{id}', {
        params: { path: { id: device.id } },
        body: { name: name.trim() },
      })
    );
    setSaving(false);
    if (outcome.ok) {
      setEditing(false);
      onChanged();
    } else if (outcome.problem.refusal?.kind === 'notFound') {
      setEditing(false);
      onNotFound(deviceGone(outcome.problem));
    } else {
      setProblem(outcome.problem);
    }
  }

  function confirmRelease() {
    setReleaseProblem(null);
    setRelease('confirming');
  }

  /** DELETE /devices/{id}; safe to resend (ADR-0011, HAR-136), so a twin failure offers Retry. */
  async function releaseDevice(step: 'releasing' | 'retrying') {
    setRelease(step);
    const outcome = await callApi(
      () => api.DELETE('/devices/{id}', { params: { path: { id: device.id } } }),
      { action: 'releaseDevice' }
    );
    if (outcome.ok) {
      onReleased(device.id);
      return;
    }
    if (outcome.problem.refusal?.kind === 'notFound') {
      onNotFound(deviceGone(outcome.problem));
      return;
    }
    setRelease('idle');
    setReleaseProblem(outcome.problem);
  }

  /** A Device the API no longer has for this User: the page re-reads its list. */
  function deviceGone(problem: ApiProblem): ApiProblem {
    return {
      ...problem,
      message: `Device ${device.id} was not found. The list has been refreshed.`,
    };
  }

  const twinFailed = releaseProblem?.refusal?.kind === 'deviceTwinFailed';

  return (
    <>
      <tr>
        <td>
          {editing ? (
            <form className="rename-form" onSubmit={save} aria-label={`Rename ${device.name}`}>
              <input
                aria-label="New name"
                value={name}
                onChange={e => setName(e.target.value)}
                autoFocus
              />
              <button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              <button type="button" className="secondary" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </form>
          ) : (
            <>
              {device.name}{' '}
              <button type="button" className="link" onClick={startEditing}>
                Rename
              </button>
              {release === 'idle' && (
                <button type="button" className="link" onClick={confirmRelease}>
                  Release
                </button>
              )}
            </>
          )}
          {problem && <ProblemMessage problem={problem} />}
          {releaseProblem && twinFailed && (
            <div className="notice" role="alert">
              <p>
                <ProblemMessage variant="inline" problem={releaseProblem} />
              </p>
              <button
                type="button"
                disabled={release === 'retrying'}
                onClick={() => void releaseDevice('retrying')}
              >
                {release === 'retrying' ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}
          {releaseProblem && !twinFailed && <ProblemMessage problem={releaseProblem} />}
        </td>
        <td>
          <code>{device.id}</code>
        </td>
        <td>{device.model}</td>
        <td>{device.location ?? <span className="muted">—</span>}</td>
        <td>
          <span
            className={`connection connection-${device.liveness?.state ?? 'unknown'}`}
            data-testid="device-connection"
          >
            {connectionText(device.liveness, now)}
          </span>
        </td>
        <td>
          {activeCook ? (
            <Link to={`/cooks/${encodeURIComponent(activeCook.id)}`}>
              Cooking: {activeCook.name}
            </Link>
          ) : (
            !starting && (
              <button type="button" className="secondary" onClick={() => setStarting(true)}>
                Start cook
              </button>
            )
          )}
        </td>
      </tr>
      {starting && !activeCook && (
        <tr className="form-row">
          <td colSpan={DEVICE_COLUMNS}>
            <StartCookForm device={device} onClose={() => setStarting(false)} />
          </td>
        </tr>
      )}
      {(release === 'confirming' || release === 'releasing') && (
        <tr className="form-row">
          <td colSpan={DEVICE_COLUMNS}>
            <div
              className="card confirm"
              role="group"
              aria-label={`Confirm release of ${device.name}`}
            >
              <p>
                Release {device.name}? You'll need a new code from the device to claim it again.
              </p>
              <div className="actions">
                <button
                  type="button"
                  disabled={release === 'releasing'}
                  onClick={() => void releaseDevice('releasing')}
                >
                  {release === 'releasing' ? 'Releasing…' : 'Yes, release'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={release === 'releasing'}
                  onClick={() => setRelease('idle')}
                >
                  Cancel
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
