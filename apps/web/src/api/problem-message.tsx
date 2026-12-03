import type { ApiProblem } from './problem';

/**
 * An error line with the server's message and, when known, the id a User can
 * quote (the trace id, else the body's request id); or,
 * while the page is leaving for sign-in, a quiet status instead of an error.
 */
export function ProblemMessage({ problem }: { problem: ApiProblem }) {
  if (problem.redirecting) {
    return (
      <p className="muted" role="status">
        Signing you in again…
      </p>
    );
  }
  return (
    <div className="problem" role="alert">
      <ProblemText problem={problem} />
    </div>
  );
}

/**
 * The message and the id a User can quote alone, for inside a container that
 * is already an alert: the trace id, else the body's request id.
 */
export function ProblemText({ problem }: { problem: ApiProblem }) {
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
