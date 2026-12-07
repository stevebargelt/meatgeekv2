import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { trackPageView } from './telemetry';

/**
 * Tells browser RUM each page the router arrives at: its path and query, once
 * the router has committed it, so the page view carries the url arrived at
 * (#787). A hash change is not a page: back from sign-in, MSAL takes its
 * response out of the hash. A layout effect, so a route change has started
 * its trace before any effect of the new page calls the API. Render it
 * inside the router.
 */
export function RoutePageViews(): null {
  const { pathname, search } = useLocation();
  useLayoutEffect(() => trackPageView(pathname + search), [pathname, search]);
  return null;
}
