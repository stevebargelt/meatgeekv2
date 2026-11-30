import type { Cut, Milestone } from '../api/client';
import { formatTemperature, type TemperatureUnit } from '../live/format';
import { formatDateTime } from './time';

/**
 * The Cook's Cuts, by Food Port, and each Cut's Milestones, by temperature,
 * with their state (#358). Read-only: editing Cuts and acknowledging a
 * Milestone come later. The contract's temperatures are °F; they show in the
 * device's unit, like the rest of the Cook page.
 */
export function CookCuts({ cuts, unit }: { cuts: Cut[] | undefined; unit: TemperatureUnit }) {
  const sorted = [...(cuts ?? [])].sort((a, b) => a.foodPort - b.foodPort);
  return (
    <section className="cook-cuts" aria-labelledby="cook-cuts-heading">
      <h2 id="cook-cuts-heading">Cuts</h2>
      {sorted.length === 0 ? (
        <p className="muted">No cuts.</p>
      ) : (
        <ul className="plain cut-list">
          {sorted.map(cut => (
            <CutItem key={cut.id} cut={cut} unit={unit} />
          ))}
        </ul>
      )}
    </section>
  );
}

function CutItem({ cut, unit }: { cut: Cut; unit: TemperatureUnit }) {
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
            <MilestoneItem key={milestone.id} milestone={milestone} unit={unit} />
          ))}
        </ul>
      )}
    </li>
  );
}

function MilestoneItem({ milestone, unit }: { milestone: Milestone; unit: TemperatureUnit }) {
  const what = [formatTemperature(milestone.temperature, unit), milestone.action];
  if (milestone.smokerTarget !== undefined) {
    what.push(`smoker to ${formatTemperature(milestone.smokerTarget, unit)}`);
  }
  return (
    <li className="milestone" data-state={milestone.state}>
      <span>{what.join(' · ')}</span>
      <span className={`milestone-state milestone-${milestone.state}`}>{stateText(milestone)}</span>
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
