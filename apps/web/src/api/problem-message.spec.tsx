import { render, screen } from '@testing-library/react';
import { ProblemMessage } from './problem-message';
import { problemFromResponse } from './problem';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('ProblemMessage', () => {
  it('shows the trace id the API returned as X-Request-ID, for a User to quote', () => {
    const response = new Response(null, { status: 500, headers: { 'X-Request-ID': TRACE_ID } });
    render(
      <ProblemMessage
        problem={problemFromResponse(
          { error: 'INTERNAL_SERVER_ERROR', message: 'Something broke.', requestId: 'inv-1' },
          response
        )}
      />
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe(`Something broke. Trace ID: ${TRACE_ID}`);
  });

  it("falls back to the body's request id when the trace id cannot be read", () => {
    render(<ProblemMessage problem={{ message: 'Something broke.', requestId: 'inv-1' }} />);

    expect(screen.getByRole('alert').textContent).toBe('Something broke. Request ID: inv-1');
  });

  it('shows the message alone when there is no id', () => {
    render(<ProblemMessage problem={{ message: 'Network down.' }} />);

    expect(screen.getByRole('alert').textContent).toBe('Network down.');
  });
});
