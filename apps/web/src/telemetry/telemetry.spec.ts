import {
  READING_TO_SCREEN_METRIC,
  readingToScreenMs,
  setTelemetrySink,
  trackEvent,
  trackMetric,
  trackPageView,
} from './telemetry';
import { recordingSink } from '../test/fakes';

afterEach(() => setTelemetrySink(undefined));

describe('trackMetric, trackEvent and trackPageView', () => {
  it('do nothing while no sink is set (RUM off)', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => trackMetric('m', 1)).not.toThrow();
    expect(() => trackEvent('e')).not.toThrow();
    expect(() => trackPageView('/cooks')).not.toThrow();
    // Nothing failed and was swallowed: there was nothing to call.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('pass metrics, events and page paths to the sink, with their properties', () => {
    const { sink, events, metrics, pages } = recordingSink();
    setTelemetrySink(sink);

    trackMetric('reading_to_screen_ms', 1250, { deviceId: 'd-1' });
    trackEvent('sign_in', { outcome: 'success' });
    trackPageView('/cooks?status=active');

    expect(metrics).toEqual([
      { name: 'reading_to_screen_ms', value: 1250, properties: { deviceId: 'd-1' } },
    ]);
    expect(events).toEqual([{ name: 'sign_in', properties: { outcome: 'success' } }]);
    expect(pages).toEqual(['/cooks?status=active']);
  });

  it('never throw when the sink does: the app works without telemetry', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = new Error('sdk broke');
    const fail = () => {
      throw failed;
    };
    setTelemetrySink({ trackEvent: fail, trackMetric: fail, trackPageView: fail });

    expect(() => trackMetric('m', 1)).not.toThrow();
    expect(() => trackEvent('e')).not.toThrow();
    expect(() => trackPageView('/')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith('Telemetry not recorded:', failed);
    warn.mockRestore();
  });

  it('stop sending once the sink is cleared', () => {
    const { sink, metrics } = recordingSink();
    setTelemetrySink(sink);
    setTelemetrySink(undefined);

    trackMetric('m', 1);

    expect(metrics).toEqual([]);
  });
});

describe('readingToScreenMs', () => {
  const RENDERED_AT = Date.parse('2026-11-20T15:00:02.500Z');

  it('is the time from the Device timestamp to the render', () => {
    expect(readingToScreenMs('2026-11-20T15:00:00.000Z', RENDERED_AT)).toBe(2500);
  });

  it('reads a timestamp with an offset', () => {
    expect(readingToScreenMs('2026-11-20T09:00:01.000-06:00', RENDERED_AT)).toBe(1500);
  });

  it('is negative when the Device clock runs ahead, so skew shows in the data', () => {
    expect(readingToScreenMs('2026-11-20T15:00:03.000Z', RENDERED_AT)).toBe(-500);
  });

  it('is undefined for a timestamp that does not parse', () => {
    expect(readingToScreenMs('not a time', RENDERED_AT)).toBeUndefined();
  });

  it('is sent as reading_to_screen_ms', () => {
    expect(READING_TO_SCREEN_METRIC).toBe('reading_to_screen_ms');
  });
});
