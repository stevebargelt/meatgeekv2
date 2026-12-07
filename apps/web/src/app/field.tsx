import { useId, type ReactNode } from 'react';

/** What a field's control spreads onto itself: its id and its error state. */
export interface FieldControl {
  id: string;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
}

/**
 * A labelled form field with its inline error under the control (#814). The
 * label alone names the control; the error is outside the label, so it never
 * joins that name, and the control's `aria-describedby` points at it, so a
 * screen reader reads it as the description. With no error the control has
 * neither `aria-invalid` nor `aria-describedby`.
 *
 * `children` renders the control from the props it must carry:
 * `<Field label="Name" error={e}>{control => <input {...control} />}</Field>`.
 */
export function Field({
  label,
  error,
  children,
}: {
  label: ReactNode;
  error: string | undefined;
  children: (control: FieldControl) => ReactNode;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        'aria-invalid': error ? true : undefined,
        'aria-describedby': error ? errorId : undefined,
      })}
      {error && (
        <span id={errorId} className="field-error">
          {error}
        </span>
      )}
    </div>
  );
}
