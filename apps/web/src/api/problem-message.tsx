import type { ApiProblem } from './problem';

/**
 * An error line with the server's message and, when known, its request id; or,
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

/** The message and request id alone, for inside a container that is already an alert. */
export function ProblemText({ problem }: { problem: ApiProblem }) {
  return (
    <>
      <span>{problem.message}</span>
      {problem.requestId && (
        <span className="request-id">
          {' '}
          Request ID: <code>{problem.requestId}</code>
        </span>
      )}
    </>
  );
}
