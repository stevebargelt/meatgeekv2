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
 */
export function CookAlarms({
  cook,
  unit,
  onChanged,
}: {
  cook: Cook;
  unit: TemperatureUnit;
  onChanged: (cook: Cook) => void;
}) {
  const open = (cook.alarms ?? []).filter(alarm => alarm.clearedAt === undefined);
  if (open.length === 0) return null;
  return (
    <>
      {open.map(alarm => (
        <OpenAlarm key={alarm.id} cook={cook} alarm={alarm} unit={unit} onChanged={onChanged} />
      ))}
    </>
  );
}

function alarmTitle(alarm: Alarm): string {
  switch (alarm.kind) {
    case 'smokerOutOfRange':
      return 'Smoker out of Range';
  }
}

function OpenAlarm({
  cook,
  alarm,
  unit,
  onChanged,
}: {
  cook: Cook;
  alarm: Alarm;
  unit: TemperatureUnit;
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
    cook.smokerTarget === undefined ? '' : ` (target ${formatTemperature(cook.smokerTarget, unit)})`;
  return (
    <div className="notice alarm" role="alert" aria-label="Alarm" data-kind={alarm.kind}>
      <p>
        <strong>{alarmTitle(alarm)}</strong> at {formatTemperature(alarm.temperature, unit)}
        {target}, since {formatDateTime(alarm.raisedAt)}
      </p>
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
