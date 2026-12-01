/**
 * #520 — the push-token store against an in-memory /id-partitioned container:
 * the If-Match etag on replace, the retry on 412 and on 409 (two first
 * registrations racing), the request charge of every attempt, and the anchors
 * on the token patterns. The HTTP behaviour is in
 * functions/users/push-tokens.spec.ts.
 */
import {
  FakeDevicesContainer,
  READ_CHARGE,
  WRITE_CHARGE,
} from './fake-devices-container.testing';
import {
  PUSH_TOKENS_MAX_ATTEMPTS,
  pushTokenId,
  pushTokenOwnerDocumentId,
  pushTokensDocumentId,
  PushTokensRepository,
  PushTokensStoreError,
} from './push-tokens-repository';

const USER_ID = 'tid-1:oid-owner';
const TOKEN = 'ab'.repeat(32);
const OTHER_TOKEN = 'cd'.repeat(32);
const TOKENS_DOC = pushTokensDocumentId(USER_ID);

function setup() {
  const fake = new FakeDevicesContainer();
  const repository = new PushTokensRepository(
    fake.asContainer(),
    () => new Date('2026-12-01T10:00:00.000Z')
  );
  return { fake, repository };
}

function storedTokenIds(fake: FakeDevicesContainer): string[] {
  const document = fake.stored(TOKENS_DOC) as { tokens: Array<{ id: string }> } | undefined;
  return (document?.tokens ?? []).map(t => t.id).sort();
}

/**
 * The patterns are built when the module loads. Loading it inside the test
 * that checks them lets Stryker tie the pattern mutants to that test, as it
 * runs each mutant only against the tests that loaded the mutated line.
 */
function freshPatterns() {
  jest.resetModules();
  const loaded = require('./push-tokens-repository') as typeof import('./push-tokens-repository');
  return { tokenPattern: loaded.PUSH_TOKEN_PATTERN, idPattern: loaded.PUSH_TOKEN_ID_PATTERN };
}

function replacesOf(fake: FakeDevicesContainer, id: string) {
  return fake.calls.filter(call => call.operation === 'replace' && call.id === id);
}

describe('PUSH_TOKEN_PATTERN', () => {
  it.each([TOKEN, TOKEN.toUpperCase(), 'a'.repeat(200)])('accepts %s', token => {
    expect(freshPatterns().tokenPattern.test(token)).toBe(true);
  });

  it.each([
    ['a character before the hex run', `x${TOKEN}`],
    ['a character after the hex run', `${TOKEN}x`],
    ['a space before', ` ${TOKEN}`],
    ['a newline after', `${TOKEN}\n`],
  ])('rejects a token with %s', (_why, token) => {
    expect(freshPatterns().tokenPattern.test(token)).toBe(false);
  });
});

describe('PUSH_TOKEN_ID_PATTERN', () => {
  it('accepts a SHA-256 in lowercase hex', () => {
    expect(freshPatterns().idPattern.test(pushTokenId(TOKEN))).toBe(true);
  });

  it.each([
    ['a character before the hex run', `x${pushTokenId(TOKEN)}`],
    ['a character after the hex run', `${pushTokenId(TOKEN)}x`],
    ['hex before it', `ab${pushTokenId(TOKEN)}`],
    ['hex after it', `${pushTokenId(TOKEN)}ab`],
  ])('rejects an id with %s', (_why, id) => {
    expect(freshPatterns().idPattern.test(id)).toBe(false);
  });
});

describe('PushTokensRepository writes', () => {
  it('replaces the tokens document on the etag it read (If-Match)', async () => {
    const { fake, repository } = setup();
    await repository.register(USER_ID, TOKEN);
    const etag = fake.stored(TOKENS_DOC)?.['_etag'];
    expect(etag).toEqual(expect.any(String));

    await repository.register(USER_ID, OTHER_TOKEN);

    expect(replacesOf(fake, TOKENS_DOC)).toEqual([expect.objectContaining({ ifMatch: etag })]);
  });

  it('retries on 412 when another phone wrote in between, keeping both tokens and every charge', async () => {
    const { fake, repository } = setup();
    await repository.register(USER_ID, TOKEN);
    let newEtag: unknown;
    fake.beforeReplace = id => {
      if (newEtag === undefined && id === TOKENS_DOC) {
        fake.touch(id);
        newEtag = fake.stored(id)?.['_etag'];
      }
    };
    const calledBefore = fake.calls.length;

    const result = await repository.register(USER_ID, OTHER_TOKEN);

    expect(storedTokenIds(fake)).toEqual([pushTokenId(TOKEN), pushTokenId(OTHER_TOKEN)].sort());
    const replaces = replacesOf(fake, TOKENS_DOC);
    expect(replaces).toHaveLength(2);
    expect(newEtag).toEqual(expect.any(String));
    expect(replaces[0].ifMatch).not.toBe(newEtag);
    expect(replaces[1].ifMatch).toBe(newEtag);
    // Tokens document: read, failed replace, read, replace. Owner document
    // of the new token: read (404), create.
    expect(fake.calls.slice(calledBefore).map(c => c.operation)).toEqual([
      'read',
      'replace',
      'read',
      'replace',
      'read',
      'create',
    ]);
    expect(result.requestCharge).toBe(
      READ_CHARGE + WRITE_CHARGE + READ_CHARGE + WRITE_CHARGE + READ_CHARGE + WRITE_CHARGE
    );
  });

  it('retries on 409 when two first registrations race, keeping both tokens', async () => {
    const { fake, repository } = setup();
    const otherPhonesFirst = {
      id: TOKENS_DOC,
      userId: USER_ID,
      tokens: [
        {
          id: pushTokenId(OTHER_TOKEN),
          token: OTHER_TOKEN,
          registeredAt: '2026-12-01T09:59:00.000Z',
        },
      ],
    };
    let raced = false;
    fake.beforeCreate = id => {
      if (!raced && id === TOKENS_DOC) {
        raced = true;
        // The other phone's first registration lands first.
        fake.seed(otherPhonesFirst);
      }
    };

    const result = await repository.register(USER_ID, TOKEN);

    expect(result.created).toBe(true);
    expect(storedTokenIds(fake)).toEqual([pushTokenId(TOKEN), pushTokenId(OTHER_TOKEN)].sort());
    expect(fake.calls.filter(c => c.id === TOKENS_DOC).map(c => c.operation)).toEqual([
      'read',
      'create',
      'read',
      'replace',
    ]);
    // Tokens document: read (404), failed create, read, replace. Owner
    // document: read (404), create.
    expect(result.requestCharge).toBe(
      READ_CHARGE + WRITE_CHARGE + READ_CHARGE + WRITE_CHARGE + READ_CHARGE + WRITE_CHARGE
    );
  });

  it(`gives up after ${PUSH_TOKENS_MAX_ATTEMPTS} attempts, reporting 412 and the charge of each`, async () => {
    const { fake, repository } = setup();
    await repository.register(USER_ID, TOKEN);
    let touches = 0;
    // Exactly as many conflicts as the store tries: a store that tried once
    // more would find none and succeed, so it fails this test, not hang.
    fake.beforeReplace = id => {
      if (touches < PUSH_TOKENS_MAX_ATTEMPTS && id === TOKENS_DOC) {
        touches += 1;
        fake.touch(id);
      }
    };

    const error = await repository.register(USER_ID, OTHER_TOKEN).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PushTokensStoreError);
    expect(error).toMatchObject({
      statusCode: 412,
      requestCharge: PUSH_TOKENS_MAX_ATTEMPTS * (READ_CHARGE + WRITE_CHARGE),
    });
    expect(replacesOf(fake, TOKENS_DOC)).toHaveLength(PUSH_TOKENS_MAX_ATTEMPTS);
    expect(storedTokenIds(fake)).toEqual([pushTokenId(TOKEN)]);
  });

  it(`gives up after ${PUSH_TOKENS_MAX_ATTEMPTS} attempts on repeated 409`, async () => {
    const { fake, repository } = setup();
    for (let i = 0; i < PUSH_TOKENS_MAX_ATTEMPTS; i++) {
      fake.failNext('create', 409);
    }

    const error = await repository.register(USER_ID, TOKEN).catch((e: unknown) => e);

    expect(error).toMatchObject({
      statusCode: 409,
      requestCharge: PUSH_TOKENS_MAX_ATTEMPTS * (READ_CHARGE + WRITE_CHARGE),
    });
    expect(fake.calls.filter(c => c.operation === 'create')).toHaveLength(PUSH_TOKENS_MAX_ATTEMPTS);
  });

  it.each([503, 404, 429])('does not retry a %s from the write', async status => {
    const { fake, repository } = setup();
    await repository.register(USER_ID, TOKEN);
    fake.failNext('replace', status);

    const error = await repository.register(USER_ID, OTHER_TOKEN).catch((e: unknown) => e);

    expect(error).toMatchObject({ statusCode: status, requestCharge: READ_CHARGE + WRITE_CHARGE });
    expect(replacesOf(fake, TOKENS_DOC)).toHaveLength(1);
    expect(fake.stored(pushTokenOwnerDocumentId(pushTokenId(OTHER_TOKEN)))).toBeUndefined();
  });
});
