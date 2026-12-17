import { useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useApi } from '../api/api-context';
import type { ClaimDeviceRequest } from '../api/client';
import { callApi } from '../api/outcome';
import type { ApiProblem } from '../api/problem';
import { ProblemMessage } from '../api/problem-message';
import { Field, type FieldControl } from '../app/field';
import {
  formatClaimCode,
  validateClaim,
  type ClaimDeviceInput,
  type FieldErrors,
} from './validation';

/**
 * `/devices/claim[?deviceId=<id>]`: claim a device with the code it shows
 * (HAR-130). The onboarding command prints this URL with the device id; the
 * code is never in a URL. It is held only in this form's state, and the field
 * is cleared once the claim succeeds.
 */
export function ClaimDevicePage() {
  const api = useApi();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [input, setInput] = useState<ClaimDeviceInput>(() => ({
    deviceId: params.get('deviceId') ?? '',
    claimCode: '',
    name: '',
    location: '',
  }));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<ApiProblem | null>(null);
  // The claim that could not tell the Device (503 DEVICE_TWIN_UPDATE_FAILED):
  // Retry resends it as it was, which is safe (ADR-0011, HAR-136).
  const [retryBody, setRetryBody] = useState<ClaimDeviceRequest | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Formatting the code moves characters, so the caret is put back after the
  // same symbols it was after.
  const codeField = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null || codeField.current === null) return;
    codeField.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [input.claimCode]);

  function typeCode(event: ChangeEvent<HTMLInputElement>) {
    const { value, cursor } = formatClaimCode(
      event.target.value,
      event.target.selectionStart ?? event.target.value.length
    );
    caret.current = cursor;
    setInput(current => ({ ...current, claimCode: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(null);
    const errors = validateClaim(input);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    // The code goes as typed: the API normalizes it. No model: the API
    // stores "MeatGeek" (openapi-typescript types a defaulted field as
    // required, hence the cast below).
    const body: Omit<ClaimDeviceRequest, 'model'> = {
      deviceId: input.deviceId,
      claimCode: input.claimCode,
      name: input.name.trim(),
    };
    const location = input.location.trim();
    if (location !== '') body.location = location;
    await send(body as ClaimDeviceRequest);
  }

  /** POST /devices/claim; the refusal's words are the API outcome's. */
  async function send(body: ClaimDeviceRequest) {
    setSubmitting(true);
    const outcome = await callApi(() => api.POST('/devices/claim', { body }), {
      action: 'claimDevice',
    });
    setSubmitting(false);
    if (outcome.ok) {
      // Committed before the page goes, so the field is blank even then.
      flushSync(() => setInput(current => ({ ...current, claimCode: '' })));
      navigate('/');
      return;
    }
    setProblem(outcome.problem);
    setRetryBody(outcome.problem.refusal?.kind === 'deviceTwinFailed' ? body : null);
  }

  const field = (key: keyof ClaimDeviceInput, control: FieldControl) => ({
    ...control,
    name: key,
    value: input[key],
  });
  const set = (key: keyof ClaimDeviceInput) => (event: ChangeEvent<HTMLInputElement>) =>
    setInput(current => ({ ...current, [key]: event.target.value }));

  return (
    <section className="claim-device">
      <h1>Claim a device</h1>
      <p>
        Run the setup command on your device. It prints the device ID and a claim code; enter both
        here.
      </p>
      <form className="card" onSubmit={submit} noValidate aria-label="Claim a device">
        <Field label="Device ID" error={fieldErrors.deviceId}>
          {control => (
            <input {...field('deviceId', control)} onChange={set('deviceId')} autoComplete="off" />
          )}
        </Field>
        <Field label="Claim code" error={fieldErrors.claimCode}>
          {control => (
            <input
              {...field('claimCode', control)}
              ref={codeField}
              onChange={typeCode}
              placeholder="XXXX-XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              className="claim-code"
            />
          )}
        </Field>
        <Field label="Name" error={fieldErrors.name}>
          {control => <input {...field('name', control)} onChange={set('name')} />}
        </Field>
        <Field
          label={
            <>
              Location<span className="muted"> (optional)</span>
            </>
          }
          error={fieldErrors.location}
        >
          {control => <input {...field('location', control)} onChange={set('location')} />}
        </Field>
        {problem && retryBody ? (
          <div className="notice" role="alert">
            <p>
              <ProblemMessage variant="inline" problem={problem} />
            </p>
            <button type="button" disabled={submitting} onClick={() => void send(retryBody)}>
              {submitting ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        ) : (
          problem && <ProblemMessage problem={problem} />
        )}
        <div className="actions">
          <button type="submit" disabled={submitting}>
            {submitting ? 'Claiming…' : 'Claim device'}
          </button>
          <Link to="/">Cancel</Link>
        </div>
      </form>
    </section>
  );
}
