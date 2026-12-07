/**
 * HAR-72 — the OpenAPI drift check. `nx test api` runs it on every pull request.
 *
 * libs/api-specs/spec/openapi.yaml is the contract the web and iOS clients
 * share. This suite fails when it stops being true of the API:
 *   (a) the (METHOD, route) pairs main.ts registers with `app.http` differ from
 *       the spec's (METHOD, path) pairs;
 *   (b) an operation does not require the bearer scheme or declares no 401, or
 *       the 401 body's `reason` enum differs from what principal.ts returns;
 *   (c) the spec does not validate as OpenAPI 3.0;
 *   (d) a SignalR message built by the real producers does not match its
 *       `x-signalr` schema.
 * It also keeps ErrorCode honest: the spec's enum equals api-interfaces'
 * ERROR_CODES, and every code a handler writes is in it.
 */
import * as fs from 'fs';
import * as path from 'path';

import SwaggerParser from '@apidevtools/swagger-parser';
import Ajv, { type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import type { HttpRequest, InvocationContext } from '@azure/functions';
import { createNoopMeter } from '@opentelemetry/api';
import { ERROR_CODES, type Cook } from '@meatgeekv2/api-interfaces';
import type { OpenAPIV3 } from 'openapi-types';

import {
  activityContentState,
  endCookActivity,
} from '../functions/cooks/lock-screen/cook-activity';
import { activityStartPayload } from '../functions/cooks/lock-screen/cook-activity-start';
import { restartCookActivity } from '../functions/cooks/lock-screen/cook-activity-restart';
import { DEVICE_NOT_OWNED } from '../functions/cooks/device-ownership';
import { at, COOK, Harness, OWNER } from '../functions/cooks/targets-harness.testing';
import { broadcastTemperatureHandler } from '../functions/signalr/broadcast-temperature';
import {
  buildCookEnvelope,
  COOK_CHANGED,
  COOK_STARTED,
  COOK_STOPPED,
  HUB_NAME,
  signalROutput,
  TEMPERATURE,
  type SignalRTemperatureMessage,
} from '../functions/signalr/envelope';
import { listPushTokensHandler, registerPushTokenHandler } from '../functions/users/push-tokens';
import {
  principalFromHeaderValue,
  principalFromRequest,
  unauthenticatedResponse,
} from '../shared/auth/principal';
import { FakeDevicesContainer } from '../shared/cosmos/fake-devices-container.testing';
import { PushTokensRepository } from '../shared/cosmos/push-tokens-repository';
import type { StoredCookDocument } from '../shared/cosmos/cooks-repository';
import {
  compareRoutes,
  formatRouteDrift,
  normalisePath,
  operationsMissingAuth,
  registeredOperations,
  specOperations,
  type HttpRegistrationLike,
  type Operation,
} from './contract-drift.testing';
import { stampTraceRequestId } from '../shared/telemetry/trace-request-id';

const SPEC_PATH = path.resolve(__dirname, '../../../../libs/api-specs/spec/openapi.yaml');
const API_SOURCE = path.resolve(__dirname, '..');

// #416: under `nx run api:mutate` Stryker instruments the handlers in its
// sandbox (`error: stryMutAct_9fa48("12") ? "" : '…'`), so the error-code scan
// would find nothing. Stryker's core sets STRYKER_MUTATOR_WORKER in each worker;
// `nx test api` still runs the scan, and the rest of this file runs under both.
const itOnSourceText = process.env['STRYKER_MUTATOR_WORKER'] ? it.skip : it;

const mockHttpRegistrations = new Map<string, HttpRegistrationLike>();
const mockPostInvocationHooks: unknown[] = [];
/** #760: every trigger's options (HTTP, Event Hub, timer), by function name. */
const mockTriggerRegistrations = new Map<string, { extraOutputs?: unknown[] }>();

jest.mock('@azure/functions', () => {
  const actual = jest.requireActual('@azure/functions');
  return {
    ...actual,
    app: {
      http: (name: string, options: HttpRegistrationLike & { extraOutputs?: unknown[] }) => {
        mockHttpRegistrations.set(name, options);
        mockTriggerRegistrations.set(name, options);
      },
      // Not HTTP routes: the drift check is about app.http only.
      eventHub: (name: string, options: { extraOutputs?: unknown[] }) => {
        mockTriggerRegistrations.set(name, options);
      },
      // HAR-86: the rollupTemperatures change-feed trigger; asserted in
      // rollup-temperatures.integration.spec.ts.
      cosmosDB: () => undefined,
      timer: (name: string, options: { extraOutputs?: unknown[] }) => {
        mockTriggerRegistrations.set(name, options);
      },
      hook: {
        postInvocation: (handler: unknown) => {
          mockPostInvocationHooks.push(handler);
        },
      },
    },
  };
});

interface SignalRExtension {
  hub: string;
  negotiate: string;
  messages: Record<string, OpenAPIV3.SchemaObject>;
}

let validated: OpenAPIV3.Document;
let dereferenced: OpenAPIV3.Document;

beforeAll(async () => {
  // Importing main.ts is the Functions v4 registration path. It reads no
  // configuration and builds no client at import (MG-59 FIX 1).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../main');
  validated = (await SwaggerParser.validate(SPEC_PATH)) as OpenAPIV3.Document;
  dereferenced = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
});

function schemaAt(name: string): OpenAPIV3.SchemaObject {
  const schema = dereferenced.components?.schemas?.[name];
  if (!schema) throw new Error(`components.schemas.${name} is missing`);
  return schema as OpenAPIV3.SchemaObject;
}

function signalR(): SignalRExtension {
  return (dereferenced as unknown as { 'x-signalr': SignalRExtension })['x-signalr'];
}

/** Ajv for OpenAPI 3.0 schemas: `example` and other OpenAPI keywords are
 *  ignored, OpenAPI's numeric formats are accepted, and the string formats the
 *  spec uses are checked. */
function compile(schema: OpenAPIV3.SchemaObject): ValidateFunction {
  const ajv = new Ajv({ strict: false, allErrors: true, logger: false });
  addFormats(ajv);
  for (const format of ['double', 'float', 'int32', 'int64']) {
    ajv.addFormat(format, true);
  }
  return ajv.compile(schema);
}

function expectValid(validate: ValidateFunction, value: unknown): void {
  const valid = validate(value);
  expect({ valid, errors: validate.errors ?? null }).toEqual({ valid: true, errors: null });
}

describe('X-Request-ID: main.ts stamps the trace id on every HTTP response', () => {
  it('registers stampTraceRequestId as its one post-invocation hook', () => {
    expect(mockPostInvocationHooks).toEqual([stampTraceRequestId]);
  });
});

describe('(a) routes: main.ts registrations equal the spec operations', () => {
  it('main.ts registers HTTP routes (the capture works)', () => {
    expect(mockHttpRegistrations.size).toBeGreaterThan(0);
  });

  it('every (METHOD, route) in main.ts is in the spec, and every spec operation is in main.ts', () => {
    const drift = compareRoutes(
      registeredOperations(mockHttpRegistrations),
      specOperations(validated)
    );
    const message = formatRouteDrift(drift);
    if (message) throw new Error(message);
    expect(drift).toEqual({ missingFromSpec: [], missingFromApi: [] });
  });

  it('treats a parameter by position, not by name', () => {
    expect(normalisePath('cooks/{cookId}/stop')).toBe('/cooks/{}/stop');
    expect(normalisePath('/cooks/{id}/stop')).toBe('/cooks/{}/stop');
    expect(normalisePath('items/{id:int}/{slug?}')).toBe('/items/{}/{}');
    const api: Operation[] = [{ method: 'POST', path: '/cooks/{cookId}/stop', source: 'stopCook' }];
    const spec: Operation[] = [{ method: 'POST', path: '/cooks/{id}/stop', source: 'stopCook' }];
    expect(compareRoutes(api, spec)).toEqual({ missingFromSpec: [], missingFromApi: [] });
  });

  it('fails, naming the route, when main.ts gains a route the spec lacks', () => {
    const registrations = new Map(mockHttpRegistrations);
    registrations.set('throwawayRoute', { methods: ['GET'], route: 'throwaway/{thing}' });

    const drift = compareRoutes(registeredOperations(registrations), specOperations(validated));

    expect(drift.missingFromApi).toEqual([]);
    expect(drift.missingFromSpec).toEqual([
      { method: 'GET', path: '/throwaway/{thing}', source: 'throwawayRoute' },
    ]);
    expect(formatRouteDrift(drift)).toContain(
      'Routes main.ts registers that the spec does not describe:\n  - GET /throwaway/{thing} (throwawayRoute)'
    );
  });

  it('fails when main.ts adds a method to an existing route', () => {
    const registrations = new Map(mockHttpRegistrations);
    registrations.set('deleteCooks', { methods: ['DELETE'], route: 'cooks' });

    const drift = compareRoutes(registeredOperations(registrations), specOperations(validated));

    expect(formatRouteDrift(drift)).toContain('  - DELETE /cooks (deleteCooks)');
  });

  it('fails when a registration has no methods (Azure Functions would accept every method)', () => {
    const registrations = new Map(mockHttpRegistrations);
    registrations.set('anyMethod', { route: 'cooks' });

    const drift = compareRoutes(registeredOperations(registrations), specOperations(validated));

    expect(drift.missingFromSpec).toEqual([{ method: 'ANY', path: '/cooks', source: 'anyMethod' }]);
  });

  it('fails, naming the operation, when the spec loses an operation main.ts serves', () => {
    const altered = structuredClone(validated);
    delete altered.paths['/cooks/{cookId}/stop'];
    delete altered.paths['/devices/{id}']?.patch;

    const drift = compareRoutes(
      registeredOperations(mockHttpRegistrations),
      specOperations(altered)
    );

    expect(drift.missingFromApi).toEqual([]);
    expect(drift.missingFromSpec).toEqual([
      { method: 'POST', path: '/cooks/{cookId}/stop', source: 'stopCook' },
      { method: 'PATCH', path: '/devices/{id}', source: 'updateDevice' },
    ]);
    const message = formatRouteDrift(drift);
    expect(message).toContain('  - POST /cooks/{cookId}/stop (stopCook)');
    expect(message).toContain('  - PATCH /devices/{id} (updateDevice)');
  });

  it('fails, naming the operation, when the spec describes a route main.ts does not serve', () => {
    const altered = structuredClone(validated);
    // PATCH /cooks/{id} is not served (HAR-75 added only GET /cooks/{cookId}).
    altered.paths['/cooks/{id}'] = {
      patch: { operationId: 'updateCook', responses: { '200': { description: 'ok' } } },
    };

    const drift = compareRoutes(
      registeredOperations(mockHttpRegistrations),
      specOperations(altered)
    );

    expect(drift.missingFromSpec).toEqual([]);
    expect(drift.missingFromApi).toEqual([
      { method: 'PATCH', path: '/cooks/{id}', source: 'updateCook' },
    ]);
    expect(formatRouteDrift(drift)).toContain(
      'Operations the spec describes that main.ts does not register:\n  - PATCH /cooks/{id} (updateCook)'
    );
  });

  it('HAR-145: neither main.ts nor the spec has POST /devices (a device is owned only by claiming it)', () => {
    const isFirstCome = (operation: Operation) =>
      operation.path === '/devices' && ['POST', 'ANY'].includes(operation.method);
    expect(registeredOperations(mockHttpRegistrations).filter(isFirstCome)).toEqual([]);
    expect(specOperations(validated).filter(isFirstCome)).toEqual([]);
    expect(validated.paths['/devices']?.get?.operationId).toBe('getDevices');
    expect(validated.paths['/devices/claim']?.post?.operationId).toBe('claimDevice');
  });

  it("#595: /otlp takes traces and metrics only; a client's logs have no route", () => {
    const otlp = (operations: Operation[]) =>
      operations
        .filter(operation => operation.path.startsWith('/otlp'))
        .map(operation => `${operation.method} ${operation.path}`)
        .sort();
    const expected = ['POST /otlp/v1/metrics', 'POST /otlp/v1/traces'];
    expect(otlp(registeredOperations(mockHttpRegistrations))).toEqual(expected);
    expect(otlp(specOperations(validated))).toEqual(expected);
  });
});

describe('(b) auth: every operation requires the bearer token and declares a 401', () => {
  it('has no operation without bearer security or a 401', () => {
    expect(operationsMissingAuth(validated)).toEqual([]);
  });

  it('fails for an operation that opts out of security or drops its 401', () => {
    const altered = structuredClone(validated);
    const listCooks = altered.paths['/cooks']?.get as OpenAPIV3.OperationObject;
    listCooks.security = [];
    const getDevices = altered.paths['/devices']?.get as OpenAPIV3.OperationObject;
    delete getDevices.responses['401'];
    const getRecipe = altered.paths['/recipes/{id}']?.get as OpenAPIV3.OperationObject;
    getRecipe.security = [{ bearerAuth: [] }, {}];

    expect(operationsMissingAuth(altered)).toEqual([
      'GET /cooks: does not require bearerAuth',
      'GET /devices: declares no 401 response',
      'GET /recipes/{id}: does not require bearerAuth',
    ]);
  });

  it('declares the bearer scheme as an http bearer token', () => {
    const scheme = validated.components?.securitySchemes?.[
      'bearerAuth'
    ] as OpenAPIV3.HttpSecurityScheme;
    expect({ type: scheme.type, scheme: scheme.scheme }).toEqual({
      type: 'http',
      scheme: 'bearer',
    });
  });

  it("lists exactly principal.ts's failure reasons, and the 401 body principal.ts builds matches", () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
    const reasons = new Set<string>();
    for (const header of [
      undefined,
      'not base64 json',
      encode({ claims: [] }),
      encode({ claims: [{ typ: 'oid', val: 'object-id' }] }),
    ]) {
      const result = principalFromHeaderValue(header);
      if (result.authenticated) throw new Error('expected an unauthenticated result');
      reasons.add(result.reason);
    }

    const schema = schemaAt('UnauthenticatedError');
    const reasonEnum = (schema.properties?.['reason'] as OpenAPIV3.SchemaObject).enum;
    expect([...reasons].sort()).toEqual([...(reasonEnum ?? [])].sort());

    const validate = compile(schema);
    for (const reason of reasons) {
      const response = unauthenticatedResponse(
        reason as Parameters<typeof unauthenticatedResponse>[0],
        'invocation-1'
      );
      expect(response.status).toBe(401);
      expectValid(validate, response.jsonBody);
    }
  });
});

describe('(c) the spec validates', () => {
  it('is a valid OpenAPI 3.0 document (swagger-parser)', () => {
    expect(validated.openapi).toMatch(/^3\.0\./);
  });

  it('has a server whose base path is /api, where the Functions host serves every route', () => {
    for (const server of validated.servers ?? []) {
      expect(new URL(server.url).pathname).toBe('/api');
    }
    expect(validated.servers?.length).toBeGreaterThan(0);
  });
});

describe('HAR-143: a device carries its live connection, never connectionStatus', () => {
  const DEVICE = {
    id: 'smoker-1',
    userId: 'tid:oid',
    name: 'Backyard',
    model: 'MeatGeek',
    isActive: true,
  };

  it('a Device with connection validates, with lastActivityAt set or null', () => {
    const validate = compile(schemaAt('Device'));
    expectValid(validate, {
      ...DEVICE,
      connection: { state: 'connected', lastActivityAt: '2026-11-20T12:00:00.000Z' },
    });
    expectValid(validate, { ...DEVICE, connection: { state: 'unknown', lastActivityAt: null } });
    expect(schemaAt('DeviceConnectionState').enum).toEqual([
      'connected',
      'disconnected',
      'unknown',
    ]);
  });

  it('refuses connectionStatus, a connection without lastActivityAt, and an unknown state', () => {
    const validate = compile(schemaAt('Device'));
    expect(validate({ ...DEVICE, connectionStatus: 'unknown' })).toBe(false);
    expect(validate({ ...DEVICE, connection: { state: 'connected' } })).toBe(false);
    expect(validate({ ...DEVICE, connection: { state: 'online', lastActivityAt: null } })).toBe(
      false
    );
  });
});

describe('ErrorCode lists every code the API emits', () => {
  it("equals api-interfaces' ERROR_CODES", () => {
    const codes = schemaAt('ErrorCode').enum ?? [];
    expect([...codes].sort()).toEqual([...ERROR_CODES].sort());
  });

  itOnSourceText('includes every error code a handler writes', () => {
    const emitted = new Set<string>([DEVICE_NOT_OWNED]);
    const patterns = [/\berror:\s*'([A-Z][A-Z_]+)'/g, /\berrorBody\(\s*'([A-Z][A-Z_]+)'/g];
    const visit = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'contract') visit(full);
        } else if (/\.ts$/.test(entry.name) && !/\.(spec|testing)\.ts$/.test(entry.name)) {
          const source = fs.readFileSync(full, 'utf8');
          for (const pattern of patterns) {
            for (const match of source.matchAll(pattern)) emitted.add(match[1]);
          }
        }
      }
    };
    visit(API_SOURCE);

    // Guard against a scan that silently finds nothing.
    expect(emitted.size).toBeGreaterThanOrEqual(10);
    const codes = new Set(schemaAt('ErrorCode').enum ?? []);
    expect([...emitted].filter(code => !codes.has(code))).toEqual([]);
  });
});

describe('(d) SignalR: the messages the API builds match their x-signalr schemas', () => {
  const ownerId = 'tenant-id:object-id';

  function cook(overrides: Partial<Cook> = {}): Cook {
    return {
      id: '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d',
      userId: ownerId,
      deviceId: 'meatgeek3',
      name: 'Brisket',
      status: 'active',
      startTime: '2026-11-20T12:00:00.000Z',
      smokerTarget: 225,
      cuts: [
        {
          id: 'cut-1',
          name: 'Brisket',
          meatType: 'brisket',
          weight: 12.5,
          foodPort: 1,
          milestones: [
            { id: 'wrap', temperature: 165, action: 'Wrap', smokerTarget: 250, state: 'pending' },
          ],
        },
      ],
      notes: 'post oak',
      ...overrides,
    };
  }

  /** HAR-81: the push is addressed to the device's owner; no Cosmos here. */
  const ownerDeps = {
    ownerOf: async () => 'tid-1:oid-owner',
    now: () => new Date('2026-11-20T18:04:06.000Z'),
    meter: createNoopMeter(),
  };

  function broadcastContext(): {
    context: InvocationContext;
    sent: () => SignalRTemperatureMessage[];
  } {
    const set = jest.fn();
    const context = {
      invocationId: 'invocation-1',
      triggerMetadata: {
        systemPropertiesArray: [
          {
            'iothub-connection-device-id': 'meatgeek3',
            'iothub-enqueuedtime': '2026-11-20T18:04:05.500Z',
          },
        ],
        enqueuedTimeUtcArray: ['2026-11-20T18:04:05.600Z'],
      },
      extraOutputs: { set },
      log: jest.fn(),
    } as unknown as InvocationContext;
    return {
      context,
      sent: () => {
        expect(set).toHaveBeenCalledWith(signalROutput, expect.any(Array));
        return set.mock.calls[0][1] as SignalRTemperatureMessage[];
      },
    };
  }

  it('names the hub, the negotiate route and exactly the targets the API sends', () => {
    const extension = signalR();
    expect(extension.hub).toBe(HUB_NAME);
    expect(Object.keys(extension.messages).sort()).toEqual(
      [TEMPERATURE, COOK_STARTED, COOK_STOPPED, COOK_CHANGED].sort()
    );
    expect(validated.paths[extension.negotiate]?.post).toBeDefined();
    expect(
      registeredOperations(mockHttpRegistrations).some(
        operation =>
          operation.method === 'POST' &&
          normalisePath(operation.path) === normalisePath(extension.negotiate)
      )
    ).toBe(true);
  });

  it('#760: every function that writes an Active Cook the Owner sees registers the SignalR output', () => {
    const announcing = [
      'acknowledgeMilestone',
      'acknowledgeAlarm',
      'updateCookTargets',
      'updateSmokerTarget',
      'updateSmokerRange',
      'recordTargetsReached',
      'deviceSilentAlarms',
    ];
    expect(
      announcing.filter(
        name => !(mockTriggerRegistrations.get(name)?.extraOutputs ?? []).includes(signalROutput)
      )
    ).toEqual([]);
  });

  it('temperature: what broadcastTemperature sends matches the schema', async () => {
    const { context, sent } = broadcastContext();
    await broadcastTemperatureHandler(
      [
        {
          deviceId: 'spoofed-by-the-body',
          timestamp: '2026-11-20T18:04:05.123Z',
          cookId: '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d',
          smokerTemp: 225.5,
          food1Temp: 160.25,
          food2Temp: 98,
          food3Temp: 'not a number',
        },
      ],
      context,
      ownerDeps
    );

    const messages = sent();
    expect(messages).toHaveLength(1);
    expect(messages[0].target).toBe(TEMPERATURE);
    expect(messages[0].userId).toBe('tid-1:oid-owner');
    const [reading] = messages[0].arguments;
    expect(reading.deviceId).toBe('meatgeek3');
    expectValid(compile(signalR().messages[TEMPERATURE]), reading);
  });

  it('temperature: a minimal reading (no cook, no temperatures) matches the schema', async () => {
    const { context, sent } = broadcastContext();
    await broadcastTemperatureHandler([{}], context, ownerDeps);

    const [reading] = sent()[0].arguments;
    expectValid(compile(signalR().messages[TEMPERATURE]), reading);
  });

  it('temperature: the schema has exactly the TemperatureReading fields plus enqueuedTimeUtc', () => {
    const reading = Object.keys(schemaAt('TemperatureReading').properties ?? {});
    const message = Object.keys(signalR().messages[TEMPERATURE].properties ?? {});
    expect(message.sort()).toEqual([...reading, 'enqueuedTimeUtc'].sort());
  });

  it('cook_started: buildCookEnvelope matches the schema', () => {
    const envelope = buildCookEnvelope(COOK_STARTED, cook(), 'correlation-1');
    expect(envelope.cookId).toBe(envelope.payload.id);
    expectValid(compile(signalR().messages[COOK_STARTED]), envelope);
  });

  it('cook_stopped: buildCookEnvelope matches the schema', () => {
    const envelope = buildCookEnvelope(
      COOK_STOPPED,
      cook({ status: 'completed', endTime: '2026-11-20T20:00:00.000Z' }),
      'correlation-1'
    );
    expect('cookId' in envelope).toBe(false);
    expectValid(compile(signalR().messages[COOK_STOPPED]), envelope);
  });

  it('#734 cook_changed: buildCookEnvelope matches the schema', () => {
    const envelope = buildCookEnvelope(COOK_CHANGED, cook(), 'correlation-1');
    expect(envelope.cookId).toBe(envelope.payload.id);
    expectValid(compile(signalR().messages[COOK_CHANGED]), envelope);
    expect(compile(signalR().messages[COOK_CHANGED])({ ...envelope, type: COOK_STARTED })).toBe(
      false
    );
  });

  it('a cook with reached and acknowledged Milestones matches Cook and both cook events', () => {
    const base = cook();
    const reached = cook({
      cuts: [
        {
          ...base.cuts![0],
          milestones: [
            {
              id: 'wrap',
              temperature: 165,
              action: 'Wrap',
              state: 'acknowledged',
              reachedAt: '2026-11-20T13:05:10.000Z',
              acknowledgedAt: '2026-11-20T13:06:00.000Z',
            },
            {
              id: 'pull',
              temperature: 203,
              action: 'Pull',
              state: 'reached',
              reachedAt: '2026-11-20T19:40:00.000Z',
            },
          ],
        },
      ],
    });
    expectValid(compile(schemaAt('Cook')), reached);
    expectValid(
      compile(signalR().messages[COOK_STOPPED]),
      buildCookEnvelope(COOK_STOPPED, { ...reached, status: 'completed' }, 'c')
    );
    expectValid(
      compile(signalR().messages[COOK_CHANGED]),
      buildCookEnvelope(COOK_CHANGED, reached, 'c')
    );

    const cookSchema = compile(schemaAt('Cook'));
    const milestone = reached.cuts![0].milestones[0];
    const withMilestone = (m: unknown) =>
      ({ ...reached, cuts: [{ ...reached.cuts![0], milestones: [m] }] }) as unknown;
    expect(cookSchema(withMilestone({ ...milestone, state: 'done' }))).toBe(false);
    expect(cookSchema({ ...reached, cuts: [{ ...reached.cuts![0], foodPort: 5 }] })).toBe(false);
    // #362: the per-probe fields are gone from the Cook.
    expect(cookSchema({ ...reached, targetTemps: { probe1: 203 } })).toBe(false);
    expect(cookSchema({ ...reached, targetsReached: {} })).toBe(false);
    expect(cookSchema({ ...reached, meatType: 'brisket' })).toBe(false);
    expect(cookSchema({ ...reached, targetsPending: { probe1: '2026-11-20T13:05:05.000Z' } })).toBe(
      false
    );
  });

  it('#369: a cook carries its Smoker Target history, Smoker Range and Smoker Ready', () => {
    const cookSchema = compile(schemaAt('Cook'));
    const smoker = cook({
      smokerTarget: 275,
      smokerTargets: [
        { temperature: 225, setAt: '2026-11-20T12:00:00.000Z' },
        { temperature: 275, setAt: '2026-11-20T15:00:00.000Z' },
      ],
      smokerRange: 25,
      smokerReady: { state: 'ready', readyAt: '2026-11-20T15:20:00.000Z', temperature: 270 },
    });
    expectValid(cookSchema, smoker);
    expectValid(
      compile(signalR().messages[COOK_STARTED]),
      buildCookEnvelope(COOK_STARTED, smoker, 'c')
    );
    expectValid(cookSchema, { ...smoker, smokerReady: { state: 'pending' } });
    expect(cookSchema({ ...smoker, smokerReady: { state: 'reached' } })).toBe(false);
    expect(cookSchema({ ...smoker, smokerTargets: [{ temperature: 225 }] })).toBe(false);
    // Stored-only state is not part of the Cook.
    expect(cookSchema({ ...smoker, smokerReadyStored: { seen: 'x' } })).toBe(false);
    expect(cookSchema({ ...smoker, maxTemps: { grill: 300 } })).toBe(false);

    const target = compile(schemaAt('UpdateSmokerTargetRequest'));
    expectValid(target, { smokerTarget: 250 });
    expectValid(target, { smokerTarget: 1000 });
    expect(target({ smokerTarget: -1 })).toBe(false);
    // "Above 0", as the route refuses 0.
    expect(target({ smokerTarget: 0 })).toBe(false);
    expect(target({ smokerTarget: 1001 })).toBe(false);
    expect(target({})).toBe(false);
    const range = compile(schemaAt('UpdateSmokerRangeRequest'));
    expectValid(range, { smokerRange: 15 });
    expectValid(range, { smokerRange: 200 });
    expect(range({ smokerRange: 0 })).toBe(false);
    expect(range({ smokerRange: 201 })).toBe(false);
    const defaultRange = compile(
      schemaAt('UserPreferences').properties?.['defaultSmokerRange'] as OpenAPIV3.SchemaObject
    );
    expectValid(defaultRange, 200);
    expect(defaultRange(0)).toBe(false);
    expect(defaultRange(201)).toBe(false);
    expect(range({ smokerRange: 15, smokerTarget: 250 })).toBe(false);
  });

  it('the smoker target is described as a target, not a setpoint', () => {
    for (const name of ['TargetTemperatures', 'StartCookRequest', 'Milestone']) {
      expect(JSON.stringify(schemaAt(name))).not.toMatch(/setpoint/i);
    }
  });

  it('rejects a message that does not match (the validation is not vacuous)', () => {
    const started = buildCookEnvelope(COOK_STARTED, cook(), 'correlation-1');
    const stopped = buildCookEnvelope(COOK_STOPPED, cook({ status: 'completed' }), 'c');

    expect(compile(signalR().messages[COOK_STARTED])({ ...started, extra: true })).toBe(false);
    expect(compile(signalR().messages[COOK_STOPPED])({ ...stopped, cookId: 'x' })).toBe(false);
    expect(compile(signalR().messages[COOK_STARTED])(stopped)).toBe(false);
    expect(
      compile(signalR().messages[TEMPERATURE])({ deviceId: 'meatgeek3', timestamp: 'x' })
    ).toBe(false);
  });
});

describe('#244: the push-token routes answer with the shapes the spec names', () => {
  const token = 'ab'.repeat(32);
  const principal = Buffer.from(
    JSON.stringify({
      claims: [
        { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: 'oid-1' },
        { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: 'tid-1' },
      ],
    })
  ).toString('base64');

  function request(body?: unknown) {
    return {
      json: async () => body,
      headers: {
        get: (k: string) => (k.toLowerCase() === 'x-ms-client-principal' ? principal : null),
      },
      query: { get: () => null },
      params: {},
    } as unknown as HttpRequest;
  }
  const context = () =>
    ({ invocationId: 'inv', log: jest.fn(), error: jest.fn() }) as unknown as InvocationContext;

  it('POST answers a PushToken, GET a PushTokenListResponse, and the token is in neither', async () => {
    const repository = new PushTokensRepository(
      new FakeDevicesContainer().asContainer(),
      () => new Date('2026-11-27T10:00:00.000Z')
    );
    const deps = { resolvePrincipal: principalFromRequest, getRepository: () => repository };

    expectValid(compile(schemaAt('RegisterPushTokenRequest')), { token });
    const registered = await registerPushTokenHandler(request({ token }), context(), deps);
    expect(registered.status).toBe(201);
    expectValid(compile(schemaAt('PushToken')), registered.jsonBody);

    const listed = await listPushTokensHandler(request(), context(), deps);
    expectValid(compile(schemaAt('PushTokenListResponse')), listed.jsonBody);
    expect(JSON.stringify([registered.jsonBody, listed.jsonBody])).not.toContain(token);
    expect(
      compile(schemaAt('PushToken'))({
        id: token.toUpperCase(),
        registeredAt: '2026-11-27T10:00:00.000Z',
      })
    ).toBe(false);
  });
});

describe('#250: the lock-screen activity pushes carry the spec content state', () => {
  function contentStates(sent: ReadonlyArray<{ path?: string; body: string }>): unknown[] {
    return sent
      .filter(r => r.path?.startsWith('/4/broadcasts/'))
      .map(r => (JSON.parse(r.body) as { aps: { 'content-state': unknown } }).aps['content-state']);
  }

  it('each update and the end the server sends validate as CookActivityContentState', async () => {
    const h = new Harness();
    h.startCook({ grill: 225, probe1: 203 });
    await h.send({ n: 1, smokerTemp: 224, food1Temp: 202 });
    await h.send({ n: 2, smokerTemp: 224, food1Temp: 204 });
    await h.send({ n: 3, smokerTemp: 225, food1Temp: 205 });
    const stored = await h.repository.getStoredCook(OWNER, COOK);
    await endCookActivity(
      { ...stored!, status: 'completed', endTime: at(4) },
      { getChannels: () => h.deps.getActivityChannels(), now: () => h.now }
    );

    const states = contentStates(h.lockScreen.sent);
    expect(states.length).toBeGreaterThanOrEqual(3);
    const validate = compile(schemaAt('CookActivityContentState'));
    for (const state of states) {
      expectValid(validate, state);
    }
    expect(states[states.length - 1]).toMatchObject({ ended: true });
  });

  it('#296: an update carrying the open Alarm, acknowledged or not, validates', () => {
    const validate = compile(schemaAt('CookActivityContentState'));
    const cook: StoredCookDocument = {
      id: COOK,
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { grill: 225 },
    };
    const alarm = {
      id: `smokerOutOfRange:${at(27)}`,
      kind: 'smokerOutOfRange' as const,
      raisedAt: at(27),
      temperature: 300,
    };
    for (const open of [alarm, { ...alarm, acknowledgedAt: at(30) }]) {
      const state = activityContentState(
        { ...cook, alarms: [open] },
        undefined,
        'fahrenheit',
        new Date(at(31))
      );
      expect(state.alarm).toBeDefined();
      expectValid(validate, state);
    }
    expect(
      validate({
        temperatureUnit: 'fahrenheit',
        alarm: { kind: 'smokerOutOfRange', raisedAt: at(27) },
      })
    ).toBe(false);
  });

  it('the cook carries its broadcast channel as the spec describes', async () => {
    const h = new Harness();
    h.startCook({});
    await h.send({ n: 1, smokerTemp: 224 });

    const withChannel = await h.returnedCook();
    expect(withChannel.liveActivityChannelId).toBe('channel-1');
    expectValid(compile(schemaAt('Cook')), withChannel);
  });

  it('#251: the push-to-start carries the spec attributes and content state', () => {
    const cook: Cook = {
      id: 'cook-1',
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: '2026-11-28T17:59:59.000Z',
      cuts: [
        {
          id: 'cut-1',
          name: 'Brisket',
          meatType: 'brisket',
          foodPort: 1,
          milestones: [{ id: 'pull', temperature: 203, action: 'Pull', state: 'pending' }],
        },
      ],
      liveActivityChannelId: 'channel-abc',
    };
    for (const unit of ['fahrenheit', 'celsius'] as const) {
      const { aps } = activityStartPayload(cook, unit, new Date('2026-11-28T18:00:00.000Z')) as {
        aps: { attributes: unknown; 'content-state': unknown };
      };
      expectValid(compile(schemaAt('CookActivityAttributes')), aps.attributes);
      expectValid(compile(schemaAt('CookActivityContentState')), aps['content-state']);
    }
    expect(
      compile(schemaAt('CookActivityAttributes'))({
        cookId: 'c',
        cookName: 'n',
        startTime: 't',
        extra: 1,
      })
    ).toBe(false);
  });

  it("#252: the restart's push-to-start and its replaced end carry the spec shapes", async () => {
    const h = new Harness();
    h.startCook({ grill: 225, probe1: 203 });
    await h.send({ n: 1, smokerTemp: 224, food1Temp: 202 });
    const stored = await h.repository.getStoredCook(OWNER, COOK);
    const starts: unknown[] = [];
    const phone = { id: 'p1', token: 'aa', registeredAt: at(0), activityStartToken: 'bb' };
    const outcome = await restartCookActivity(stored!, [phone], 'fahrenheit', {
      getChannels: () => h.deps.getActivityChannels(),
      getApns: () => ({
        startActivity: async (_token: string, payload: unknown) => {
          starts.push(payload);
          return { accepted: true, status: 200 } as never;
        },
      }),
      now: () => h.now,
    });
    expect(outcome.endedOld).toBe(true);
    const [start] = starts as Array<{ aps: { attributes: unknown; 'content-state': unknown } }>;
    expectValid(compile(schemaAt('CookActivityAttributes')), start.aps.attributes);
    expectValid(compile(schemaAt('CookActivityContentState')), start.aps['content-state']);
    const states = contentStates(h.lockScreen.sent);
    const end = states[states.length - 1];
    expectValid(compile(schemaAt('CookActivityContentState')), end);
    expect(end).toMatchObject({ replaced: true });
  });

  it('rejects a content state that does not match (the validation is not vacuous)', () => {
    const validate = compile(schemaAt('CookActivityContentState'));
    expect(validate({ temperatureUnit: 'fahrenheit', smokerTemp: '224' })).toBe(false);
    expect(validate({ temperatureUnit: 'fahrenheit', extra: true })).toBe(false);
  });
});
