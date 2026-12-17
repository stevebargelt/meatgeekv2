import type { ApiProblem } from './problem';

/**
 * The only way to show a Problem: an error with the server's message and,
 * when known, the id a User can quote (the trace id, else the body's request
 * id); or, while the page is leaving for sign-in, a quiet status instead of an
 * error. `block` is an alert of its own. `inline` sits in a row beside a
 * button, or inside a notice that is already the alert, so it adds no alert
 * role of its own (a second alert inside one would be announced twice).
 */
export function ProblemMessage({
  problem,
  variant = 'block',
}: {
  problem: ApiProblem;
  variant?: 'block' | 'inline';
}) {
  if (problem.redirecting) {
    return variant === 'inline' ? (
      <span className="muted" role="status">
        Signing you in again…
      </span>
    ) : (
      <p className="muted" role="status">
        Signing you in again…
      </p>
    );
  }
  return variant === 'inline' ? (
    <span className="problem">
      <ProblemText problem={problem} />
    </span>
  ) : (
    <div className="problem" role="alert">
      <ProblemText problem={problem} />
    </div>
  );
}

function ProblemText({ problem }: { problem: ApiProblem }) {
  return (
    <>
      <span>{problem.message}</span>
      {problem.traceId ? (
        <QuotableId label="Trace ID" id={problem.traceId} />
      ) : (
        problem.requestId && <QuotableId label="Request ID" id={problem.requestId} />
      )}
    </>
  );
}

function QuotableId({ label, id }: { label: string; id: string }) {
  return (
    <span className="request-id">
      {' '}
      {label}: <code>{id}</code>
    </span>
  );
}
