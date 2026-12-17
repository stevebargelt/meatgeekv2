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

describe('ProblemMessage: block and inline', () => {
  const plain = { message: 'Something broke.', traceId: TRACE_ID };
  const redirecting = {
    message: 'Your session needs you to sign in again. Redirecting to Microsoft…',
    redirecting: true as const,
  };

  it('block: a plain Problem is an alert of its own', () => {
    const { container } = render(<ProblemMessage variant="block" problem={plain} />);

    const alert = screen.getByRole('alert');
    expect(alert.tagName).toBe('DIV');
    expect(alert.className).toBe('problem');
    expect(alert.textContent).toBe(`Something broke. Trace ID: ${TRACE_ID}`);
    expect(container.textContent).toBe(alert.textContent);
  });

  it('inline: a plain Problem is a span in the row, adding no alert of its own', () => {
    const { container } = render(<ProblemMessage variant="inline" problem={plain} />);

    expect(screen.queryByRole('alert')).toBeNull();
    const span = container.firstElementChild;
    expect(span?.tagName).toBe('SPAN');
    expect(span?.className).toBe('problem');
    expect(span?.textContent).toBe(`Something broke. Trace ID: ${TRACE_ID}`);
  });

  it.each(['block', 'inline'] as const)(
    '%s: a redirecting Problem is a quiet status, never the error text',
    variant => {
      const { container } = render(<ProblemMessage variant={variant} problem={redirecting} />);

      const status = screen.getByRole('status');
      expect(status.tagName).toBe(variant === 'block' ? 'P' : 'SPAN');
      expect(status.className).toBe('muted');
      expect(container.textContent).toBe('Signing you in again…');
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it('is block when no variant is given', () => {
    render(<ProblemMessage problem={plain} />);

    expect(screen.getByRole('alert').tagName).toBe('DIV');
  });
});
