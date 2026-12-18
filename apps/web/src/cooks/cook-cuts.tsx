import { useState } from 'react';
import { useApi } from '../api/api-context';
import type { Cook, Cut, Milestone } from '../api/client';
import { callApi } from '../api/outcome';
import type { ApiProblem } from '../api/problem';
import { ProblemMessage } from '../api/problem-message';
import { formatTemperature, type TemperatureUnit } from '../live/format';
import { formatDateTime } from './time';

/**
 * The Cook's Cuts, by Food Port, and each Cut's Milestones, by temperature,
 * with their state (#358). While the Cook is active the Owner can
 * acknowledge a reached Milestone (#624), and change the Cuts with the page's
 * Edit targets (#1069, ./cook-edit-targets.tsx); a completed or cancelled
 * Cook's are read-only. The contract's temperatures are °F; they show in the device's
 * unit, like the rest of the Cook page.
 */
export function CookCuts({
  cook,
  unit,
  onChanged,
}: {
  cook: Cook;
  unit: TemperatureUnit;
  onChanged: (cook: Cook) => void;
}) {
  const active = cook.status === 'active';
  const sorted = [...(cook.cuts ?? [])].sort((a, b) => a.foodPort - b.foodPort);
  return (
    <section className="cook-cuts" aria-labelledby="cook-cuts-heading">
      <h2 id="cook-cuts-heading">Cuts</h2>
      {sorted.length === 0 ? (
        <p className="muted">No cuts.</p>
      ) : (
        <ul className="plain cut-list">
          {sorted.map(cut => (
            <CutItem
              key={cut.id}
              cook={cook}
              cut={cut}
              unit={unit}
              active={active}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function CutItem({
  cook,
  cut,
  unit,
  active,
  onChanged,
}: {
  cook: Cook;
  cut: Cut;
  unit: TemperatureUnit;
  active: boolean;
  onChanged: (cook: Cook) => void;
}) {
  const port = `Food ${cut.foodPort}`;
  const milestones = [...cut.milestones].sort((a, b) => a.temperature - b.temperature);
  return (
    <li className="card cut" aria-label={`${port}: ${cut.name}`} data-food-port={cut.foodPort}>
      <h3>
        {port} · {cut.name}
      </h3>
      <p className="muted">
        {cut.weight === undefined ? cut.meatType : `${cut.meatType} · ${cut.weight} lb`}
      </p>
      {milestones.length === 0 ? (
        <p className="muted">No milestones.</p>
      ) : (
        <ul className="plain milestone-list">
          {milestones.map(milestone => (
            <MilestoneItem
              key={milestone.id}
              cookId={cook.id}
              milestone={milestone}
              unit={unit}
              canAcknowledge={active && milestone.state === 'reached'}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function MilestoneItem({
  cookId,
  milestone,
  unit,
  canAcknowledge,
  onChanged,
}: {
  cookId: string;
  milestone: Milestone;
  unit: TemperatureUnit;
  canAcknowledge: boolean;
  onChanged: (cook: Cook) => void;
}) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ApiProblem | undefined>(undefined);

  async function acknowledge() {
    setBusy(true);
    setProblem(undefined);
    const outcome = await callApi(() =>
      api.POST('/cooks/{cookId}/milestones/{milestoneId}/acknowledge', {
        params: { path: { cookId, milestoneId: milestone.id } },
      })
    );
    setBusy(false);
    if (outcome.ok) onChanged(outcome.data);
    else setProblem(outcome.problem);
  }

  const what = [formatTemperature(milestone.temperature, unit), milestone.action];
  if (milestone.smokerTarget !== undefined) {
    what.push(`smoker to ${formatTemperature(milestone.smokerTarget, unit)}`);
  }
  return (
    <li className="milestone" data-state={milestone.state}>
      <span>{what.join(' · ')}</span>
      <span className={`milestone-state milestone-${milestone.state}`}>{stateText(milestone)}</span>
      {canAcknowledge && (
        <button
          type="button"
          disabled={busy}
          aria-label={`Acknowledge ${milestone.action}`}
          onClick={() => void acknowledge()}
        >
          Acknowledge
        </button>
      )}
      {problem !== undefined && <ProblemMessage variant="inline" problem={problem} />}
    </li>
  );
}

function stateText(milestone: Milestone): string {
  switch (milestone.state) {
    case 'pending':
      return 'Pending';
    case 'reached':
      return milestone.reachedAt ? `Reached ${formatDateTime(milestone.reachedAt)}` : 'Reached';
    case 'acknowledged':
      return milestone.acknowledgedAt
        ? `Acknowledged ${formatDateTime(milestone.acknowledgedAt)}`
        : 'Acknowledged';
  }
}
