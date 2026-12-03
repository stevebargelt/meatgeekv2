import {
  AuthError,
  BrowserCacheLocation,
  EventType,
  InteractionType,
  PublicClientApplication,
  type AuthenticationResult,
  type IPublicClientApplication,
} from '@azure/msal-browser';
import type { AppConfig } from '../config/config';
import { trackEvent, trackMetric, type TelemetryProperties } from '../telemetry/telemetry';

/**
 * The SPA's MSAL instance. MSAL's browser flow is authorization code + PKCE;
 * there is no client secret. Tokens are cached in sessionStorage (MSAL's
 * default, stated here so nobody has to look it up).
 */
export function createMsalInstance(config: AppConfig): PublicClientApplication {
  const instance = new PublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
      redirectUri: window.location.origin,
    },
    cache: { cacheLocation: BrowserCacheLocation.SessionStorage },
  });
  trackActiveAccount(instance);
  trackSignIn(instance);
  return instance;
}

/**
 * Keeps MSAL's active account set: after a redirect sign-in completes, and on
 * a reload when the session cache already holds an account.
 */
export function trackActiveAccount(instance: IPublicClientApplication): void {
  instance.addEventCallback(event => {
    if (
      (event.eventType === EventType.LOGIN_SUCCESS ||
        event.eventType === EventType.ACQUIRE_TOKEN_SUCCESS) &&
      event.payload
    ) {
      const { account } = event.payload as AuthenticationResult;
      if (account) {
        instance.setActiveAccount(account);
      }
    }
  });
}

/** The interactions that are a User signing in; silent renewals are not. */
const SIGN_IN_INTERACTIONS: ReadonlySet<InteractionType | null> = new Set([
  InteractionType.Redirect,
  InteractionType.Popup,
]);

/**
 * Records each sign-in's outcome for the "Sign-in success" objective
 * (#433 decision 10): an event `sign_in` and a metric `sign_in_success`
 * (1 or 0, so its average is the success rate), with `outcome`,
 * `interaction` and, on failure, MSAL's `errorCode`.
 *
 * In MSAL 5 `loginRedirect` is `acquireTokenRedirect`: a sign-in ends with
 * ACQUIRE_TOKEN_SUCCESS or _FAILURE of interaction type Redirect, on the
 * page Entra sends the browser back to, both for the first sign-in and for
 * signing in again when silent renewal cannot. Register before
 * `handleRedirectPromise`, which handles that return (`MsalProvider` calls it
 * on mount).
 */
export function trackSignIn(instance: IPublicClientApplication): void {
  instance.addEventCallback(event => {
    if (!SIGN_IN_INTERACTIONS.has(event.interactionType)) return;
    const interaction = String(event.interactionType);
    if (event.eventType === EventType.ACQUIRE_TOKEN_SUCCESS) {
      recordSignIn(true, { outcome: 'success', interaction });
    } else if (event.eventType === EventType.ACQUIRE_TOKEN_FAILURE) {
      const errorCode = event.error instanceof AuthError ? event.error.errorCode : 'unknown';
      // A second redirect refused while one is under way: src/auth/token.ts
      // swallows it, and no User saw a failure.
      if (errorCode === 'interaction_in_progress') return;
      recordSignIn(false, { outcome: 'failure', interaction, errorCode });
    }
  });
}

function recordSignIn(succeeded: boolean, properties: TelemetryProperties): void {
  trackEvent('sign_in', properties);
  trackMetric('sign_in_success', succeeded ? 1 : 0, properties);
}

/** Run once after `initialize()`: picks up an account left in the session cache. */
export function restoreActiveAccount(instance: IPublicClientApplication): void {
  if (!instance.getActiveAccount()) {
    const [first] = instance.getAllAccounts();
    if (first) {
      instance.setActiveAccount(first);
    }
  }
}
