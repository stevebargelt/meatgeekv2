/**
 * @jest-environment-options {"url": "https://meatgeekv2-web.vercel.app/cooks/abc?tab=chart#top"}
 */
import {
  BrowserCacheLocation,
  EventType,
  type AccountInfo,
  type Configuration,
  type EventCallbackFunction,
  type EventMessage,
  type EventPayload,
  type IPublicClientApplication,
} from '@azure/msal-browser';
import { createMsalInstance, restoreActiveAccount, trackActiveAccount } from './msal';

const mockConstructed: Configuration[] = [];

jest.mock('@azure/msal-browser', () => {
  const actual = jest.requireActual('@azure/msal-browser');
  return {
    ...actual,
    PublicClientApplication: jest.fn().mockImplementation((config: Configuration) => {
      mockConstructed.push(config);
      return { addEventCallback: jest.fn() };
    }),
  };
});

const CONFIG = {
  apiBaseUrl: 'https://example.test/api',
  tenantId: '7466b411-ac2e-49a0-b5d5-b1e866d26bac',
  clientId: '508bb3be-30f9-4b03-8d95-93e086de85e1',
  apiScope: 'api://x/access_as_user',
};

describe('createMsalInstance', () => {
  beforeEach(() => {
    mockConstructed.length = 0;
  });

  // Entra matches redirect URIs exactly. The registered sign-in ones are
  // https://meatgeekv2-web.vercel.app and http://localhost:3000: no path, no
  // trailing slash. Using the page's full URL, or adding a slash, gives
  // AADSTS50011. (Silent renewal uses /silent-renew.html instead; see token.ts.)
  it('redirects to the bare origin, with no path and no trailing slash', () => {
    createMsalInstance(CONFIG);

    const redirectUri = mockConstructed[0]?.auth.redirectUri;
    expect(redirectUri).toBe(window.location.origin);
    expect(redirectUri).toBe('https://meatgeekv2-web.vercel.app');
    expect(redirectUri).not.toMatch(/\/$/);
  });

  it('keeps tokens in sessionStorage', () => {
    createMsalInstance(CONFIG);

    expect(mockConstructed[0]?.cache?.cacheLocation).toBe(BrowserCacheLocation.SessionStorage);
  });

  it('tracks the active account on the instance it returns', () => {
    const instance = createMsalInstance(CONFIG);

    expect(instance.addEventCallback).toHaveBeenCalledTimes(1);
  });

  it('uses the configured client id and tenant authority', () => {
    createMsalInstance(CONFIG);

    expect(mockConstructed[0]?.auth.clientId).toBe(CONFIG.clientId);
    expect(mockConstructed[0]?.auth.authority).toBe(
      'https://login.microsoftonline.com/7466b411-ac2e-49a0-b5d5-b1e866d26bac'
    );
  });
});

function account(name: string): AccountInfo {
  return {
    homeAccountId: `${name}-home`,
    environment: 'login.microsoftonline.com',
    tenantId: CONFIG.tenantId,
    username: `${name}@example.test`,
    localAccountId: `${name}-local`,
  };
}

/**
 * Stands in for the four IPublicClientApplication methods msal.ts uses. Like
 * MSAL's setActiveAccount, setting a missing account clears the active one;
 * addEventCallback returns a callback id, as MSAL's does. Every
 * setActiveAccount call is recorded.
 */
class FakeMsalClient {
  readonly callbacks: EventCallbackFunction[] = [];
  readonly setCalls: (AccountInfo | null)[] = [];
  private active: AccountInfo | null;

  constructor(
    private readonly cached: AccountInfo[] = [],
    active: AccountInfo | null = null
  ) {
    this.active = active;
  }

  addEventCallback(callback: EventCallbackFunction): string {
    this.callbacks.push(callback);
    return `callback-${this.callbacks.length}`;
  }

  setActiveAccount(next: AccountInfo | null): void {
    this.setCalls.push(next);
    this.active = next ?? null;
  }

  getActiveAccount(): AccountInfo | null {
    return this.active;
  }

  getAllAccounts(): AccountInfo[] {
    return [...this.cached];
  }

  asClient(): IPublicClientApplication {
    return this as unknown as IPublicClientApplication;
  }

  emit(eventType: EventType, payload: EventPayload): void {
    const message: EventMessage = {
      eventType,
      interactionType: null,
      payload,
      error: null,
      correlationId: 'correlation-1',
      timestamp: 0,
    };
    this.callbacks.forEach(callback => callback(message));
  }
}

function authResult(acct: AccountInfo | null): EventPayload {
  return { account: acct, accessToken: 'token' } as unknown as EventPayload;
}

describe('trackActiveAccount', () => {
  const previous = account('previous');
  const signedIn = account('signed-in');

  function tracked(): FakeMsalClient {
    const fake = new FakeMsalClient([], previous);
    trackActiveAccount(fake.asClient());
    return fake;
  }

  it('registers one event callback', () => {
    expect(tracked().callbacks).toHaveLength(1);
  });

  it('sets the account of a completed sign-in active', () => {
    const fake = tracked();

    fake.emit(EventType.LOGIN_SUCCESS, authResult(signedIn));

    expect(fake.getActiveAccount()).toBe(signedIn);
  });

  it('sets the account of a refreshed token active', () => {
    const fake = tracked();

    fake.emit(EventType.ACQUIRE_TOKEN_SUCCESS, authResult(signedIn));

    expect(fake.getActiveAccount()).toBe(signedIn);
  });

  it.each([
    EventType.ACQUIRE_TOKEN_START,
    EventType.ACQUIRE_TOKEN_FAILURE,
    EventType.HANDLE_REDIRECT_END,
    EventType.LOGOUT_SUCCESS,
  ])('leaves the active account alone on %s, even with an account in the payload', eventType => {
    const fake = tracked();

    fake.emit(eventType, authResult(signedIn));

    expect(fake.getActiveAccount()).toBe(previous);
    expect(fake.setCalls).toStrictEqual([]);
  });

  it.each([EventType.LOGIN_SUCCESS, EventType.ACQUIRE_TOKEN_SUCCESS])(
    'leaves the active account alone on %s with no payload',
    eventType => {
      const fake = tracked();

      fake.emit(eventType, null);

      expect(fake.getActiveAccount()).toBe(previous);
      expect(fake.setCalls).toStrictEqual([]);
    }
  );

  it.each([EventType.LOGIN_SUCCESS, EventType.ACQUIRE_TOKEN_SUCCESS])(
    'leaves the active account alone on %s when the payload has no account',
    eventType => {
      const fake = tracked();

      fake.emit(eventType, authResult(null));

      expect(fake.getActiveAccount()).toBe(previous);
      expect(fake.setCalls).toStrictEqual([]);
    }
  );
});

describe('restoreActiveAccount', () => {
  const first = account('first');
  const second = account('second');

  it('with no active account, sets the first cached account active', () => {
    const fake = new FakeMsalClient([first, second]);

    restoreActiveAccount(fake.asClient());

    expect(fake.getActiveAccount()).toBe(first);
    expect(fake.setCalls).toStrictEqual([first]);
  });

  it('with an account already active, changes nothing', () => {
    const fake = new FakeMsalClient([first, second], second);

    restoreActiveAccount(fake.asClient());

    expect(fake.getActiveAccount()).toBe(second);
    expect(fake.setCalls).toStrictEqual([]);
  });

  // MSAL's getAllAccounts returns [] when the cache is empty, so `first` is
  // undefined here and setActiveAccount must not be called with it.
  it('with no cached account, changes nothing', () => {
    const fake = new FakeMsalClient([]);

    restoreActiveAccount(fake.asClient());

    expect(fake.getActiveAccount()).toBeNull();
    expect(fake.setCalls).toStrictEqual([]);
  });
});
