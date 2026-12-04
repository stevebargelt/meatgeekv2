import { useState } from 'react';
import { useApi } from '../api/api-context';
import type { Alarm, Cook } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';
import { ProblemText } from '../api/problem-message';
import { formatTemperature, type TemperatureUnit } from '../live/format';
import { formatDateTime } from './time';

/**
 * The Cook's open Alarms (#296), at the top of the Cook page, with an
 * Acknowledge button that stops the Notification repeating
 * (POST /cooks/{cookId}/alarms/{alarmId}/acknowledge). An acknowledged Alarm
 * stays shown until it clears. A cleared Alarm is history: not shown here.
 * Temperatures are °F in the contract; they show in the device's unit.
 * A Food Probe Lost Alarm (#298) names its Cut and Food Port, or the Food
 * Port alone once the Cut is gone from the Cook. A Device Silent Alarm (#297)
 * says the Device has not been Live for 2 minutes.
 */
export function CookAlarms({
  cook,
  unit,
  onChanged,
}: {
  cook: Cook;
  /** Undefined when the Device's unit is unknown: the alarm then names no temperature. */
  unit: TemperatureUnit | undefined;
  onChanged: (cook: Cook) => void;
}) {
  const open = (cook.alarms ?? []).filter(alarm => alarm.clearedAt === undefined);
  return (
    <>
      {open.map(alarm => (
        <OpenAlarm key={alarm.id} cook={cook} alarm={alarm} unit={unit} onChanged={onChanged} />
      ))}
    </>
  );
}

function foodProbeLost(cook: Cook, alarm: Alarm): string {
  const cut = (cook.cuts ?? []).find(c => c.id === alarm.cutId);
  const port = `Food Port ${alarm.foodPort}`;
  return cut === undefined ? `on ${port}` : `for ${cut.name} on ${port}`;
}

function OpenAlarm({
  cook,
  alarm,
  unit,
  onChanged,
}: {
  cook: Cook;
  alarm: Alarm;
  /** Undefined when the Device's unit is unknown: the alarm then names no temperature. */
  unit: TemperatureUnit | undefined;
  onChanged: (cook: Cook) => void;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ApiProblem | undefined>(undefined);

  async function acknowledge() {
    setBusy(true);
    setProblem(undefined);
    try {
      const { data, error, response } = await api.POST(
        '/cooks/{cookId}/alarms/{alarmId}/acknowledge',
        { params: { path: { cookId: cook.id, alarmId: alarm.id } } }
      );
      if (data !== undefined) {
        onChanged(data);
        return;
      }
      setProblem(problemFromResponse(error, response));
    } catch (err) {
      setProblem(problemFromError(err));
    } finally {
      setBusy(false);
    }
  }

  const target =
    cook.smokerTarget === undefined || unit === undefined
      ? ''
      : ` (target ${formatTemperature(cook.smokerTarget, unit)})`;
  return (
    <div className="notice alarm" role="alert" aria-label="Alarm" data-kind={alarm.kind}>
      {alarm.kind === 'deviceSilent' ? (
        <p>
          <strong>Device Silent</strong>: not Live for 2 minutes, since{' '}
          {formatDateTime(alarm.raisedAt)}
        </p>
      ) : alarm.kind === 'foodProbeLost' ? (
        <p>
          <strong>Food Probe Lost</strong> {foodProbeLost(cook, alarm)}, since{' '}
          {formatDateTime(alarm.raisedAt)}
        </p>
      ) : (
        <p>
          <strong>Smoker out of Range</strong>
          {alarm.temperature === undefined || unit === undefined
            ? ''
            : ` at ${formatTemperature(alarm.temperature, unit)}`}
          {target}, since {formatDateTime(alarm.raisedAt)}
        </p>
      )}
      {alarm.acknowledgedAt !== undefined ? (
        <p className="muted">Acknowledged {formatDateTime(alarm.acknowledgedAt)}</p>
      ) : (
        <button type="button" disabled={busy} onClick={() => void acknowledge()}>
          Acknowledge
        </button>
      )}
      {problem !== undefined && (
        <p className="problem">
          <ProblemText problem={problem} />
        </p>
      )}
    </div>
  );
}
