import { context, SpanKind, SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';

/**
 * #819 — the Azure Monitor distro instruments `node:http`/`node:https`, not
 * Node's global `fetch` (undici), so the API's own REST calls (IoT Hub twins,
 * SignalR management, Key Vault sign, OTLP forward) were missing from App
 * Insights `dependencies`. This wraps a fetch so each call is one CLIENT span,
 * child of the active request or trigger span, which the exporter turns into
 * an HTTP dependency row: name `METHOD /path`, target the host, data the URL,
 * resultCode the status, success unless the call threw or answered >= 400.
 *
 * WHAT IS RECORDED
 * Only method, host, port (when not the default), the URL without its query or
 * fragment, the status, and on a throw the error's type. Never a header (so no
 * Authorization), never the query (the SignalR `userId`, a SAS `sig`), never an
 * error message (it can carry the full URL). A caller whose path can carry a
 * User id passes a {@link TracedFetchOptions.pathTemplate} that replaces it.
 * A Device id may appear in the path; the API's log lines already carry it.
 */

export interface TracedFetchOptions {
  /** Maps the request path to the path recorded; identity by default. */
  readonly pathTemplate?: (pathname: string) => string;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return undefined;
  }
}

function requestMethod(input: Parameters<typeof fetch>[0], init?: RequestInit): string {
  const method =
    init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : undefined);
  return (method ?? 'GET').toUpperCase();
}

/** Wraps `inner` so every call is recorded as a client span; the call itself is unchanged. */
export function tracedFetch(inner: typeof fetch, options: TracedFetchOptions = {}): typeof fetch {
  const pathTemplate = options.pathTemplate ?? (path => path);
  return async (input, init) => {
    const method = requestMethod(input, init);
    const url = requestUrl(input);
    const attributes: Attributes = { 'http.request.method': method };
    let name = method;
    if (url) {
      const path = pathTemplate(url.pathname);
      name = `${method} ${path}`;
      attributes['server.address'] = url.hostname;
      if (url.port) attributes['server.port'] = Number(url.port);
      attributes['url.full'] = `${url.protocol}//${url.host}${path}`;
    }
    const span = trace
      .getTracer('meatgeek-api/fetch')
      .startSpan(name, { kind: SpanKind.CLIENT, attributes }, context.active());
    try {
      const response = await inner(input, init);
      span.setAttribute('http.response.status_code', response.status);
      if (response.status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
      return response;
    } catch (error) {
      span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  };
}

/**
 * The API's one reader of Node's global `fetch` ("Global APIs have one owner",
 * docs/agents/coding-standards.md): the global fetch, traced. Every production
 * client builds its fetch from this; tests pass their own through each seam.
 */
export function tracedGlobalFetch(options: TracedFetchOptions = {}): typeof fetch {
  return tracedFetch((input, init) => fetch(input, init), options);
}
