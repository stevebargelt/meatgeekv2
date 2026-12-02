import { useState, type FormEvent } from 'react';
import { useApi } from '../api/api-context';
import type { Cook, Cut, Milestone } from '../api/client';
import { problemFromError, problemFromResponse, type ApiProblem } from '../api/problem';
import { ProblemMessage, ProblemText } from '../api/problem-message';
import { formatTemperature, type TemperatureUnit } from '../live/format';
import { CutsEditor } from './start-cook-cuts';
import { formatDateTime } from './time';
import {
  cutProblemKey,
  toCutDrafts,
  toUpdateTargetsRequest,
  validateCuts,
  type CutDraft,
  type StartCookErrors,
} from './validation';

/**
 * The Cook's Cuts, by Food Port, and each Cut's Milestones, by temperature,
 * with their state (#358). While the Cook is active the Owner can change its
 * Cuts with the start form's Cuts editor (PUT /cooks/{cookId}/targets) and
 * acknowledge a reached Milestone (#624); a completed or cancelled Cook's are
 * read-only. The contract's temperatures are °F; they show in the device's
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
  const [editing, setEditing] = useState(false);
  const active = cook.status === 'active';
  const sorted = [...(cook.cuts ?? [])].sort((a, b) => a.foodPort - b.foodPort);
  return (
    <section className="cook-cuts" aria-labelledby="cook-cuts-heading">
      <h2 id="cook-cuts-heading">Cuts</h2>
      {active && editing ? (
        <ChangeCuts
          cook={cook}
          unit={unit}
          onSaved={saved => {
            setEditing(false);
            onChanged(saved);
          }}
          onClose={() => setEditing(false)}
        />
      ) : (
        <>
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
          {active && (
            <div className="actions">
              <button type="button" className="secondary" onClick={() => setEditing(true)}>
                Change cuts
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The Cuts editor filled with the Cook's Cuts. Save reads the Cook again and
 * sends every Cut, with that read's Smoker Target (one left out would be
 * cleared); the API
 * decides which Milestones stay reached. A 400 about a Cut shows next to its
 * field, as on the start form.
 */
function ChangeCuts({
  cook,
  unit,
  onSaved,
  onClose,
}: {
  cook: Cook;
  unit: TemperatureUnit;
  onSaved: (cook: Cook) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [cuts, setCuts] = useState<CutDraft[]>(() => toCutDrafts(cook.cuts, unit));
  const [errors, setErrors] = useState<StartCookErrors>({});
  const [problem, setProblem] = useState<ApiProblem | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    setProblem(undefined);
    try {
      // The route has no If-Match and clears a Smoker Target the body leaves
      // out, so the body takes the Smoker Target and the stored Milestones
      // from the Cook as it is now, not as the page loaded it: another device
      // may have changed them since (an acknowledged Milestone sets one).
      const latest = await api.GET('/cooks/{cookId}', {
        params: { path: { cookId: cook.id } },
      });
      if (latest.data === undefined) {
        setProblem(problemFromResponse(latest.error, latest.response));
        return;
      }
      const body = toUpdateTargetsRequest(cuts, latest.data, unit);
      const { data, error, response } = await api.PUT('/cooks/{cookId}/targets', {
        params: { path: { cookId: cook.id } },
        body,
      });
      if (data !== undefined) {
        onSaved(data);
        return;
      }
      const answer = problemFromResponse(error, response);
      const key =
        response.status === 400 && answer.code === 'VALIDATION_ERROR'
          ? cutProblemKey(answer.message, body.cuts)
          : undefined;
      if (key) setErrors({ [key]: answer.message });
      else setProblem(answer);
    } catch (err) {
      setProblem(problemFromError(err));
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const found = validateCuts(cuts, unit);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    void save();
  }

  return (
    <form className="card change-cuts" onSubmit={submit} noValidate aria-label="Change cuts">
      <CutsEditor cuts={cuts} unit={unit} errors={errors} onChange={setCuts} />
      {problem !== undefined && <ProblemMessage problem={problem} />}
      <div className="actions">
        <button type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save cuts'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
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
    try {
      const { data, error, response } = await api.POST(
        '/cooks/{cookId}/milestones/{milestoneId}/acknowledge',
        { params: { path: { cookId, milestoneId: milestone.id } } }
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
      {problem !== undefined && (
        <span className="problem">
          <ProblemText problem={problem} />
        </span>
      )}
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
