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

  it.each([
    [
      'the hidden iframe times out (monitor_window_timeout)',
      new AuthError('timed_out', '', 'monitor_window_timeout'),
    ],
    [
      'the redirect bridge times out',
      new BrowserAuthError('timed_out', '', 'redirect_bridge_timeout'),
    ],
    ['Entra answers login_required', new AuthError('login_required', 'AADSTS50058')],
    [
      'Entra needs interaction',
      new InteractionRequiredAuthError('interaction_required', 'consent needed'),
    ],
  ])('redirects to sign in when %s', async (_case, error) => {
    const { msal, getToken } = getter();
    msal.acquireTokenSilent.mockRejectedValue(error);

    await expect(getToken()).rejects.toBeInstanceOf(InteractionRedirectError);

    // The full-page redirect returns to the app's own redirectUri (MSAL's
    // default), never to the silent-renew page.
    expect(msal.acquireTokenRedirect).toHaveBeenCalledWith(REDIRECT_REQUEST);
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
