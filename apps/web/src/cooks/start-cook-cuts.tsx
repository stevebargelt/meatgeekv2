import type { ReactNode } from 'react';
import { unitSymbol, type TemperatureUnit } from '../live/format';
import {
  FOOD_PORTS,
  cutErrorKey,
  milestoneErrorKey,
  newCut,
  newMilestone,
  type CutDraft,
  type CutField,
  type MilestoneDraft,
  type MilestoneField,
  type StartCookErrors,
} from './validation';

/**
 * The start form's Cuts (#623), as on iOS's start sheet: each Cut's name, kind
 * of meat, optional weight and Food Port, and its Milestones (temperature,
 * action, optional Smoker Target). A Food Port another Cut has is not offered.
 * Temperatures are typed in the device's `unit`.
 */
export function CutsEditor({
  cuts,
  unit,
  errors,
  onChange,
}: {
  cuts: CutDraft[];
  unit: TemperatureUnit;
  errors: StartCookErrors;
  onChange: (cuts: CutDraft[]) => void;
}) {
  const replace = (key: string, cut: CutDraft) =>
    onChange(cuts.map(c => (c.key === key ? cut : c)));
  return (
    <fieldset className="start-cuts">
      <legend>Cuts</legend>
      {cuts.length === 0 && <p className="muted">No cuts.</p>}
      {cuts.map((cut, index) => (
        <CutEditor
          key={cut.key}
          cut={cut}
          number={index + 1}
          takenPorts={cuts.filter(c => c.key !== cut.key).map(c => c.foodPort)}
          unit={unit}
          errors={errors}
          onChange={next => replace(cut.key, next)}
          onRemove={() => onChange(cuts.filter(c => c.key !== cut.key))}
        />
      ))}
      <button
        type="button"
        className="secondary"
        onClick={() => onChange([...cuts, newCut(crypto.randomUUID(), cuts)])}
      >
        Add cut
      </button>
    </fieldset>
  );
}

function CutEditor({
  cut,
  number,
  takenPorts,
  unit,
  errors,
  onChange,
  onRemove,
}: {
  cut: CutDraft;
  number: number;
  takenPorts: string[];
  unit: TemperatureUnit;
  errors: StartCookErrors;
  onChange: (cut: CutDraft) => void;
  onRemove: () => void;
}) {
  const error = (field: CutField) => errors[cutErrorKey(cut.key, field)];
  const text = (field: Exclude<CutField, 'foodPort'>, label: ReactNode, numeric = false) => (
    <Field label={label} error={error(field)}>
      <input
        value={cut[field]}
        inputMode={numeric ? 'decimal' : undefined}
        onChange={e => onChange({ ...cut, [field]: e.target.value })}
        aria-invalid={error(field) ? true : undefined}
      />
    </Field>
  );
  const replace = (key: string, m: MilestoneDraft) =>
    onChange({ ...cut, milestones: cut.milestones.map(x => (x.key === key ? m : x)) });
  return (
    <fieldset className="card start-cut" aria-label={`Cut ${number}`}>
      <legend>Cut {number}</legend>
      {errors[cutErrorKey(cut.key)] && (
        <p className="field-error">{errors[cutErrorKey(cut.key)]}</p>
      )}
      <div className="field-grid">
        {text('name', 'Name')}
        {text('meatType', 'Kind of meat')}
        {text('weight', <Optional>Weight (lb)</Optional>, true)}
        <Field label="Food Port" error={error('foodPort')}>
          <select
            value={cut.foodPort}
            onChange={e => onChange({ ...cut, foodPort: e.target.value })}
            aria-invalid={error('foodPort') ? true : undefined}
          >
            {cut.foodPort === '' && <option value="">Choose a Food Port</option>}
            {FOOD_PORTS.map(port => (
              <option key={port} value={String(port)} disabled={takenPorts.includes(String(port))}>
                Food {port}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {cut.milestones.map((m, index) => (
        <MilestoneEditor
          key={m.key}
          milestone={m}
          cutKey={cut.key}
          number={index + 1}
          unit={unit}
          errors={errors}
          onChange={next => replace(m.key, next)}
          onRemove={() =>
            onChange({ ...cut, milestones: cut.milestones.filter(x => x.key !== m.key) })
          }
        />
      ))}
      <div className="actions">
        <button
          type="button"
          className="secondary"
          onClick={() =>
            onChange({ ...cut, milestones: [...cut.milestones, newMilestone(crypto.randomUUID())] })
          }
        >
          Add milestone
        </button>
        <button type="button" className="secondary" onClick={onRemove}>
          Remove cut {number}
        </button>
      </div>
    </fieldset>
  );
}

function MilestoneEditor({
  milestone,
  cutKey,
  number,
  unit,
  errors,
  onChange,
  onRemove,
}: {
  milestone: MilestoneDraft;
  cutKey: string;
  number: number;
  unit: TemperatureUnit;
  errors: StartCookErrors;
  onChange: (m: MilestoneDraft) => void;
  onRemove: () => void;
}) {
  const symbol = unitSymbol(unit);
  const error = (field: MilestoneField) => errors[milestoneErrorKey(cutKey, milestone.key, field)];
  const input = (field: MilestoneField, label: ReactNode, numeric: boolean) => (
    <Field label={label} error={error(field)}>
      <input
        value={milestone[field]}
        inputMode={numeric ? 'decimal' : undefined}
        onChange={e => onChange({ ...milestone, [field]: e.target.value })}
        aria-invalid={error(field) ? true : undefined}
      />
    </Field>
  );
  return (
    <fieldset className="start-milestone" aria-label={`Milestone ${number}`}>
      <legend>Milestone {number}</legend>
      {errors[milestoneErrorKey(cutKey, milestone.key)] && (
        <p className="field-error">{errors[milestoneErrorKey(cutKey, milestone.key)]}</p>
      )}
      <div className="field-grid">
        {input('temperature', `Temperature (${symbol})`, true)}
        {input('action', 'Action', false)}
        {input('smokerTarget', <Optional>{`Smoker target (${symbol})`}</Optional>, true)}
      </div>
      <button type="button" className="secondary" onClick={onRemove}>
        Remove milestone {number}
      </button>
    </fieldset>
  );
}

function Optional({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <span className="muted"> (optional)</span>
    </>
  );
}

function Field({
  label,
  error,
  children,
}: {
  label: ReactNode;
  error: string | undefined;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}
