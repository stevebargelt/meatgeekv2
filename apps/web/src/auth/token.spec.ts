/**
 * @jest-environment-options {"url": "https://meatgeekv2-web.vercel.app/cooks/abc?tab=chart#top"}
 */
import {
  AuthError,
  BrowserAuthError,
  InteractionRequiredAuthError,
  type IPublicClientApplication,
} from '@azure/msal-browser';
import { createFakeMsal, TEST_ACCOUNT, TEST_CONFIG } from '../test/fakes';
import { InteractionRedirectError, SILENT_REDIRECT_PATH, createTokenGetter } from './token';

function getter(msal = createFakeMsal()) {
  return {
    msal,
    getToken: createTokenGetter(msal as unknown as IPublicClientApplication, TEST_CONFIG.apiScope),
  };
}

const REDIRECT_REQUEST = { scopes: [TEST_CONFIG.apiScope], account: TEST_ACCOUNT };

describe('createTokenGetter', () => {
  it("renews silently through the frameable silent-renew page, not the app's origin", async () => {
    const { msal, getToken } = getter();

    await expect(getToken()).resolves.toBe('token-from-silent');

    expect(SILENT_REDIRECT_PATH).toBe('/silent-renew.html');
    expect(msal.acquireTokenSilent).toHaveBeenCalledWith({
      ...REDIRECT_REQUEST,
      redirectUri: 'https://meatgeekv2-web.vercel.app/silent-renew.html',
    });
  });

  // Each error is built the way MSAL 5 builds it. Argument order:
  // AuthError(errorCode, correlationId, errorMessage, subError),
  // BrowserAuthError(errorCode, correlationId, subError).
  it.each([
    [
      // The default silent path (waitForBridgeResponse in BrowserUtils).
      'the redirect bridge times out',
      new BrowserAuthError('timed_out', '', 'redirect_bridge_timeout'),
    ],
    [
      // Only with system.enableLegacyPolling (IframeMonitor), which msal.ts
      // does not set; covered so that turning it on keeps the fallback.
      'the legacy iframe monitor times out',
      new AuthError('timed_out', '', undefined, 'monitor_window_timeout'),
    ],
    [
      // Entra's AADSTS50058 in the iframe: MSAL raises it as interaction required.
      'Entra answers login_required',
      new InteractionRequiredAuthError('login_required', '', 'AADSTS50058'),
    ],
    [
      'Entra needs interaction',
      new InteractionRequiredAuthError('interaction_required', '', 'consent needed'),
    ],
  ])('redirects to sign in when %s', async (_case, error) => {
    const { msal, getToken } = getter();
    msal.acquireTokenSilent.mockRejectedValue(error);

    await expect(getToken()).rejects.toBeInstanceOf(InteractionRedirectError);

    // The full-page redirect returns to the app's own redirectUri (MSAL's
    // default), never to the silent-renew page.
    expect(msal.acquireTokenRedirect).toHaveBeenCalledWith(REDIRECT_REQUEST);
  });

  // A cook page asks for a token several times at once (cook, chart, live
  // panel). One silent renewal and at most one redirect serve them all.
  describe('concurrent callers', () => {
    it('share one in-flight silent call and its token', async () => {
      const { msal, getToken } = getter();
      let answer!: (value: { accessToken: string }) => void;
      msal.acquireTokenSilent.mockReturnValue(new Promise(resolve => (answer = resolve)));

      const both = Promise.all([getToken(), getToken()]);
      answer({ accessToken: 'shared' });

      await expect(both).resolves.toEqual(['shared', 'shared']);
      expect(msal.acquireTokenSilent).toHaveBeenCalledTimes(1);
    });

    it('ask again once the shared silent call has settled', async () => {
      const { msal, getToken } = getter();
      await getToken();
      await getToken();
      expect(msal.acquireTokenSilent).toHaveBeenCalledTimes(2);
    });

    it('start exactly one redirect when the silent call fails with login_required', async () => {
      const { msal, getToken } = getter();
      msal.acquireTokenSilent.mockRejectedValue(
        new InteractionRequiredAuthError('login_required', '', 'AADSTS50058')
      );
      let navigate!: () => void;
      let redirectStarted!: () => void;
      const started = new Promise<void>(resolve => (redirectStarted = resolve));
      msal.acquireTokenRedirect.mockImplementation(() => {
        redirectStarted();
        return new Promise<void>(resolve => (navigate = resolve));
      });

      const first = getToken();
      const second = getToken();
      // A caller that arrives after the redirect has started (and the shared
      // silent call has settled) joins the redirect, and starts no second one.
      await started;
      const third = getToken();
      // Let the third caller's own silent call fail and reach the redirect
      // (microtasks only; no timer) before the page navigates.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      expect(msal.acquireTokenSilent).toHaveBeenCalledTimes(2);
      navigate();

      await expect(first).rejects.toBeInstanceOf(InteractionRedirectError);
      await expect(second).rejects.toBeInstanceOf(InteractionRedirectError);
      await expect(third).rejects.toBeInstanceOf(InteractionRedirectError);
      expect(msal.acquireTokenRedirect).toHaveBeenCalledTimes(1);
    });

    it('two getters on one MSAL instance share the redirect', async () => {
      const msal = createFakeMsal();
      const a = getter(msal).getToken;
      const b = getter(msal).getToken;
      msal.acquireTokenSilent.mockRejectedValue(
        new InteractionRequiredAuthError('login_required', '', 'AADSTS50058')
      );

      const results = await Promise.allSettled([a(), b()]);

      expect(results.map(r => r.status === 'rejected' && r.reason)).toEqual([
        expect.any(InteractionRedirectError),
        expect.any(InteractionRedirectError),
      ]);
      expect(msal.acquireTokenRedirect).toHaveBeenCalledTimes(1);
    });
  });

  it('treats interaction_in_progress from the redirect as a redirect already under way', async () => {
    const { msal, getToken } = getter();
    msal.acquireTokenSilent.mockRejectedValue(
      new InteractionRequiredAuthError('login_required', '', 'AADSTS50058')
    );
    msal.acquireTokenRedirect.mockRejectedValue(
      new BrowserAuthError('interaction_in_progress', '')
    );

    await expect(getToken()).rejects.toBeInstanceOf(InteractionRedirectError);
  });

  it('throws a redirect that fails to start, and tries again on the next call', async () => {
    const { msal, getToken } = getter();
    msal.acquireTokenSilent.mockRejectedValue(
      new InteractionRequiredAuthError('login_required', '', 'AADSTS50058')
    );
    const error = new BrowserAuthError('empty_navigate_uri', '');
    msal.acquireTokenRedirect.mockRejectedValueOnce(error);

    await expect(getToken()).rejects.toBe(error);
    await expect(getToken()).rejects.toBeInstanceOf(InteractionRedirectError);
    expect(msal.acquireTokenRedirect).toHaveBeenCalledTimes(2);
  });

  it('throws any other error without redirecting', async () => {
    const { msal, getToken } = getter();
    const error = new BrowserAuthError('no_network_connectivity', '');
    msal.acquireTokenSilent.mockRejectedValue(error);

    await expect(getToken()).rejects.toBe(error);
    expect(msal.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('says so when nobody is signed in', async () => {
    const { getToken } = getter(createFakeMsal(null));
    await expect(getToken()).rejects.toThrow('You are not signed in.');
  });
});
