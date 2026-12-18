import { useState, type FormEvent } from 'react';
import { useApi } from '../api/api-context';
import type { Cook } from '../api/client';
import { callApi, type Outcome } from '../api/outcome';
import type { ApiProblem } from '../api/problem';
import { ProblemMessage } from '../api/problem-message';
import { Field } from '../app/field';
import { unitSymbol, type TemperatureUnit } from '../live/format';
import { CutsEditor } from './start-cook-cuts';
import {
  cutProblemKey,
  targetsChange,
  toEditTargetsRequest,
  toSmokerRange,
  toTargetsInput,
  validateTargets,
  type StartCookErrors,
  type TargetsInput,
} from './validation';

/**
 * Edit targets on a running Cook's page (#1069), as iOS's one screen (#1068):
 * the Smoker Target, the Smoker Range (± in the device's unit) and the Cuts
 * with their Milestones, in one form. An ended Cook has no Edit targets. When
 * a save finds the Cook ended (409 COOK_NOT_ACTIVE), the form closes, says so,
 * and the Cook is read again.
 */
export function EditTargets({
  cook,
  unit,
  onChanged,
}: {
  cook: Cook;
  unit: TemperatureUnit;
  onChanged: (cook: Cook) => void;
}) {
  const api = useApi();
  const [editing, setEditing] = useState(false);
  const [ended, setEnded] = useState<ApiProblem | undefined>(undefined);
  const active = cook.status === 'active';

  async function onEnded(problem: ApiProblem) {
    setEditing(false);
    setEnded(problem);
    const read = await callApi(() =>
      api.GET('/cooks/{cookId}', { params: { path: { cookId: cook.id } } })
    );
    // A failed read leaves the Cook as shown: the notice already says it ended.
    if (read.ok) onChanged(read.data);
  }

  const notice = ended !== undefined && (
    <p className="notice" role="alert">
      <ProblemMessage variant="inline" problem={ended} />
    </p>
  );
  if (!active) return notice || null;
  return (
    <>
      {notice}
      {editing ? (
        <EditTargetsForm
          cook={cook}
          unit={unit}
          onChanged={onChanged}
          onEnded={problem => void onEnded(problem)}
          onClose={() => setEditing(false)}
        />
      ) : (
        <div className="actions">
          <button type="button" className="secondary" onClick={() => setEditing(true)}>
            Edit targets
          </button>
        </div>
      )}
    </>
  );
}

/** One write's outcome, with the field its 400 belongs on. */
type Written =
  | { ok: true; cook: Cook }
  | { ok: false; problem: ApiProblem; key: string | undefined };

/**
 * The form, filled from the Cook as the page shows it. Save sends only what
 * changed: PUT /targets when the Smoker Target or a Cut changed (after reading
 * the Cook again, so a Smoker Target or a Milestone another device changed
 * since is kept), then PUT /smoker-range when the range changed. Nothing
 * changed closes the form and sends nothing.
 */
function EditTargetsForm({
  cook,
  unit,
  onChanged,
  onEnded,
  onClose,
}: {
  cook: Cook;
  unit: TemperatureUnit;
  onChanged: (cook: Cook) => void;
  onEnded: (problem: ApiProblem) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [initial] = useState<TargetsInput>(() => toTargetsInput(cook, unit));
  const [input, setInput] = useState<TargetsInput>(initial);
  const [errors, setErrors] = useState<StartCookErrors>({});
  const [problem, setProblem] = useState<ApiProblem | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const symbol = unitSymbol(unit);

  async function writeTargets(): Promise<Written> {
    const latest = await callApi(() =>
      api.GET('/cooks/{cookId}', { params: { path: { cookId: cook.id } } })
    );
    if (!latest.ok) return { ok: false, problem: latest.problem, key: undefined };
    const body = toEditTargetsRequest(input, initial, latest.data, unit);
    const answer = await callApi(() =>
      api.PUT('/cooks/{cookId}/targets', { params: { path: { cookId: cook.id } }, body })
    );
    if (answer.ok) return { ok: true, cook: answer.data };
    const { message } = answer.problem;
    const key = validationOnly(answer, () =>
      message.startsWith('smokerTarget') ? 'smokerTarget' : cutProblemKey(message, body.cuts)
    );
    return { ok: false, problem: answer.problem, key };
  }

  async function writeRange(): Promise<Written> {
    const body = { smokerRange: toSmokerRange(input, unit) };
    const answer = await callApi(() =>
      api.PUT('/cooks/{cookId}/smoker-range', { params: { path: { cookId: cook.id } }, body })
    );
    if (answer.ok) return { ok: true, cook: answer.data };
    return { ok: false, problem: answer.problem, key: validationOnly(answer, () => 'smokerRange') };
  }

  async function save(change: { targets: boolean; range: boolean }) {
    setSaving(true);
    setProblem(undefined);
    let saved: Cook | undefined;
    let failed: Extract<Written, { ok: false }> | undefined;
    if (change.targets) {
      const written = await writeTargets();
      if (written.ok) saved = written.cook;
      else failed = written;
    }
    if (failed === undefined && change.range) {
      const written = await writeRange();
      if (written.ok) saved = written.cook;
      else failed = written;
    }
    setSaving(false);
    if (failed === undefined) {
      if (saved !== undefined) onChanged(saved);
      onClose();
      return;
    }
    // The targets were saved before the range failed: the page shows them.
    if (saved !== undefined) onChanged(saved);
    if (failed.problem.refusal?.kind === 'cookNotActive') onEnded(failed.problem);
    else if (failed.key !== undefined) setErrors({ [failed.key]: failed.problem.message });
    else setProblem(failed.problem);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const found = validateTargets(input, initial, unit);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const change = targetsChange(input, initial);
    if (!change.targets && !change.range) {
      onClose();
      return;
    }
    void save(change);
  }

  const number = (field: 'smokerTarget' | 'smokerRange', label: string) => (
    <Field label={label} error={errors[field]}>
      {control => (
        <input
          {...control}
          value={input[field]}
          inputMode="decimal"
          onChange={e => setInput({ ...input, [field]: e.target.value })}
        />
      )}
    </Field>
  );

  return (
    <form className="card edit-targets" onSubmit={submit} noValidate aria-label="Edit targets">
      <div className="field-grid">
        {number('smokerTarget', `Smoker target (${symbol})`)}
        {number('smokerRange', `Smoker range (± ${symbol})`)}
      </div>
      <p className="muted">Leave the Smoker target blank to clear it.</p>
      <CutsEditor
        cuts={input.cuts}
        unit={unit}
        errors={errors}
        onChange={cuts => setInput({ ...input, cuts })}
      />
      {problem !== undefined && <ProblemMessage problem={problem} />}
      <div className="actions">
        <button type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save targets'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The field a VALIDATION_ERROR belongs on; any other failure belongs on none. */
function validationOnly(
  answer: Outcome<unknown> & { ok: false },
  key: () => string | undefined
): string | undefined {
  return answer.problem.refusal?.kind === 'validation' ? key() : undefined;
}
