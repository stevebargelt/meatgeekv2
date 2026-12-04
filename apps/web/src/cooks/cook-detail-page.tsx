import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApi } from '../api/api-context';
import type { Cook } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';
import { ProblemMessage, ProblemText } from '../api/problem-message';
import type { TemperatureMessage } from '../live/hub';
import { LivePanel } from '../live/live-panel';
import { deviceUnit, formatTemperature, formatTemperatureSpread } from '../live/format';
import { MAX_PUSHED_ROWS } from './chart-series';
import { CookAlarms } from './cook-alarms';
import { CookChart } from './cook-chart';
import { CookCuts } from './cook-cuts';
import { formatDateTime, formatElapsed, useNow } from './time';
import { deviceLabel, devicesForLabels, useDeviceList } from './use-devices';

type DetailState =
  | { status: 'loading' }
  | { status: 'not-found' }
  | { status: 'error'; problem: ApiProblem }
  | { status: 'loaded'; cook: Cook };

/**
 * GET /cooks/{cookId}: the cook's fields (the current Smoker Target and Smoker
 * Range read-only), its open Alarms with Acknowledge (#296), its Cuts with
 * Change cuts and a reached Milestone's Acknowledge (#624), and a Stop button
 * while it is active.
 */
export function CookDetailPage() {
  const api = useApi();
  const { id = '' } = useParams<{ id: string }>();
  const [state, setState] = useState<DetailState>({ status: 'loading' });

  useEffect(() => {
    let current = true;
    setState({ status: 'loading' });
    (async () => {
      try {
        const { data, error, response } = await api.GET('/cooks/{cookId}', {
          params: { path: { cookId: id } },
        });
        if (!current) return;
        if (data !== undefined) setState({ status: 'loaded', cook: data });
        else if (response.status === 404) setState({ status: 'not-found' });
        else setState({ status: 'error', problem: problemFromResponse(error, response) });
      } catch (err) {
        if (current) setState({ status: 'error', problem: problemFromError(err) });
      }
    })();
    return () => {
      current = false;
    };
  }, [api, id]);

  // The cook changed on the server: it ended elsewhere (a `cook_stopped` push)
  // or one of its Milestones was reached or acknowledged (a `cook_changed`
  // push, #734). Read it again. If that read fails, show the cook the push
  // carried, which is the stored cook. Only the latest read is shown: an older
  // one that answers last (a `cook_changed` read overtaken by `cook_stopped`'s)
  // would show a stale cook.
  const latestRead = useRef<object>({});
  const reread = useCallback(
    async (fallback: Cook) => {
      const read = {};
      latestRead.current = read;
      let cook = fallback;
      try {
        const { data } = await api.GET('/cooks/{cookId}', { params: { path: { cookId: id } } });
        if (data !== undefined) cook = data;
      } catch {
        // keep the fallback
      }
      if (read !== latestRead.current) return;
      setState({ status: 'loaded', cook });
    },
    [api, id]
  );

  if (state.status === 'loading') {
    return <p className="muted">Loading cook…</p>;
  }
  if (state.status === 'not-found') {
    return (
      <section>
        <h1>This cook was not found</h1>
        <p>
          <Link to="/cooks">Back to cooks</Link>
        </p>
      </section>
    );
  }
  if (state.status === 'error') {
    return (
      <section>
        <ProblemMessage problem={state.problem} />
        <p>
          <Link to="/cooks">Back to cooks</Link>
        </p>
      </section>
    );
  }
  return (
    <CookDetail
      cook={state.cook}
      onChanged={cook => setState({ status: 'loaded', cook })}
      onServerChange={reread}
    />
  );
}

function CookDetail({
  cook,
  onChanged,
  onServerChange,
}: {
  cook: Cook;
  onChanged: (cook: Cook) => void;
  /** Reads the cook again after a push; `fallback` is the cook the push carried. */
  onServerChange: (fallback: Cook) => void;
}) {
  const deviceList = useDeviceList();
  const devices = devicesForLabels(deviceList);
  const active = cook.status === 'active';
  const now = useNow(active);
  // Readings pushed over the live panel's connection, for the chart. Kept to
  // the chart's cap: older ones can never be drawn.
  const [pushed, setPushed] = useState<TemperatureMessage[]>([]);
  const onReading = useCallback(
    (message: TemperatureMessage) =>
      setPushed(previous => [...previous, message].slice(-MAX_PUSHED_ROWS)),
    []
  );

  // Every temperature on the page is in the Device's unit, so nothing shows
  // until GET /devices answers (#649). If it failed, or the Device is not the
  // caller's any more, the unit stays unknown and no temperature is shown.
  if (devices === undefined) return <p className="muted">Loading cook…</p>;
  const device = devices.find(d => d.id === cook.deviceId);
  const unit = device === undefined ? undefined : deviceUnit(device);

  return (
    <section className="cook-detail">
      <p>
        <Link to="/cooks">← Cooks</Link>
      </p>
      <h1>{cook.name}</h1>
      {active && <CookAlarms cook={cook} unit={unit} onChanged={onChanged} />}
      <dl className="cook-fields">
        <Field label="Status">{cook.status}</Field>
        <Field label="Device">{deviceLabel(cook.deviceId, devices)}</Field>
        <Field label="Started">{formatDateTime(cook.startTime)}</Field>
        {cook.endTime ? (
          <Field label="Ended">{formatDateTime(cook.endTime)}</Field>
        ) : (
          active && (
            <Field label="Elapsed">{formatElapsed(now - new Date(cook.startTime).getTime())}</Field>
          )
        )}
        <Field label="Smoker target">
          {cook.smokerTarget !== undefined ? formatTemperature(cook.smokerTarget, unit) : undefined}
        </Field>
        <Field label="Smoker range">
          {cook.smokerRange !== undefined
            ? formatTemperatureSpread(cook.smokerRange, unit)
            : undefined}
        </Field>
        <Field label="Notes">{cook.notes}</Field>
      </dl>

      {active && <StopCook cook={cook} onStopped={onChanged} />}

      {unit === undefined ? (
        <p className="notice">
          {deviceList.status === 'error'
            ? "Temperatures are not shown: this cook's Device could not be read."
            : "Temperatures are not shown: this cook's Device is no longer yours, so its unit is not known."}
        </p>
      ) : (
        <CookCuts cook={cook} unit={unit} onChanged={onChanged} />
      )}

      {active && (
        <LivePanel
          cook={cook}
          onCookStopped={message => onServerChange(message.payload)}
          onCookChanged={message => onServerChange(message.payload)}
          onReading={onReading}
        />
      )}
      {unit !== undefined && (
        <CookChart
          cookId={cook.id}
          cookStatus={cook.status}
          pushed={pushed}
          unit={unit}
          smoker={cook}
        />
      )}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children ?? <span className="muted">—</span>}</dd>
    </>
  );
}

type StopState =
  | { step: 'idle' }
  | { step: 'confirming' }
  | { step: 'stopping' }
  | { step: 'twin-failed'; problem: ApiProblem }
  | { step: 'problem'; problem: ApiProblem };

/**
 * Stop with a confirm step. POST /cooks/{cookId}/stop is safe to resend (a
 * completed cook is returned again), so a 503 offers Retry.
 */
function StopCook({ cook, onStopped }: { cook: Cook; onStopped: (cook: Cook) => void }) {
  const api = useApi();
  const [state, setState] = useState<StopState>({ step: 'idle' });

  async function stop() {
    setState({ step: 'stopping' });
    try {
      const { data, error, response } = await api.POST('/cooks/{cookId}/stop', {
        params: { path: { cookId: cook.id } },
      });
      if (data !== undefined) {
        onStopped(data);
        return;
      }
      const problem = problemFromResponse(error, response);
      setState(
        response.status === 503 && problem.code === 'DEVICE_TWIN_UPDATE_FAILED'
          ? { step: 'twin-failed', problem }
          : { step: 'problem', problem }
      );
    } catch (err) {
      setState({ step: 'problem', problem: problemFromError(err) });
    }
  }

  if (state.step === 'confirming') {
    return (
      <div className="card confirm" role="group" aria-label="Confirm stop">
        <p>Stop {cook.name}? The cook is marked completed and the device is told to stop.</p>
        <div className="actions">
          <button type="button" onClick={() => void stop()}>
            Yes, stop cook
          </button>
          <button type="button" className="secondary" onClick={() => setState({ step: 'idle' })}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  if (state.step === 'twin-failed') {
    return (
      <div className="notice" role="alert">
        <p>The cook was stopped, but the device was not told. Retry to tell the device.</p>
        <p className="problem">
          <ProblemText problem={state.problem} />
        </p>
        <button type="button" onClick={() => void stop()}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className="actions">
      <button
        type="button"
        disabled={state.step === 'stopping'}
        onClick={() => setState({ step: 'confirming' })}
      >
        {state.step === 'stopping' ? 'Stopping…' : 'Stop cook'}
      </button>
      {state.step === 'problem' && <ProblemMessage problem={state.problem} />}
    </div>
  );
}
