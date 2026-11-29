import {
  AuthError,
  InteractionRequiredAuthError,
  type IPublicClientApplication,
} from '@azure/msal-browser';

/** Thrown while the browser is navigating away to Entra for interaction. */
export class InteractionRedirectError extends Error {
  constructor() {
    super('Your session needs you to sign in again. Redirecting to Microsoft…');
    this.name = 'InteractionRedirectError';
  }
}

export type TokenGetter = () => Promise<string>;

/**
 * Where Entra sends MSAL's hidden silent-renew iframe. The app's own pages
 * send `frame-ancestors 'none'`, so the iframe could never load them; this
 * one page (silent-renew.html, which only runs MSAL's redirect bridge) is the
 * only path vercel.json lets the app frame.
 */
export const SILENT_REDIRECT_PATH = '/silent-renew.html';

/**
 * Errors from the silent path that only a full sign-in can fix: Entra asks
 * for interaction, answers `login_required` (the 24-hour SPA refresh token
 * has expired and the session cookie cannot be used), or the hidden iframe
 * never answers (`timed_out`: monitor_window_timeout, redirect_bridge_timeout).
 */
const SIGN_IN_AGAIN_CODES = new Set(['timed_out', 'login_required', 'interaction_required']);

function needsSignIn(err: unknown): boolean {
  if (err instanceof InteractionRequiredAuthError) return true;
  if (!(err instanceof AuthError)) return false;
  return SIGN_IN_AGAIN_CODES.has(err.errorCode) || SIGN_IN_AGAIN_CODES.has(err.subError);
}

/**
 * Returns a function that yields an access token for the API scope. Every
 * API call goes through it: `acquireTokenSilent` (cache, refresh token, then
 * a hidden iframe to SILENT_REDIRECT_PATH), and when that cannot work without
 * the user a full-page `acquireTokenRedirect`.
 */
export function createTokenGetter(
  instance: IPublicClientApplication,
  apiScope: string
): TokenGetter {
  return async () => {
    const account = instance.getActiveAccount() ?? instance.getAllAccounts()[0];
    if (!account) {
      throw new Error('You are not signed in.');
    }
    const request = { scopes: [apiScope], account };
    try {
      const result = await instance.acquireTokenSilent({
        ...request,
        redirectUri: new URL(SILENT_REDIRECT_PATH, window.location.origin).href,
      });
      return result.accessToken;
    } catch (err) {
      if (needsSignIn(err)) {
        await instance.acquireTokenRedirect(request);
        throw new InteractionRedirectError();
      }
      throw err;
    }
  };
}
