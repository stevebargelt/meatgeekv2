import * as path from 'path';
import * as fs from 'fs';

import type { OpenAPIV3 } from 'openapi-types';

// swagger-parser ships with `export =`; require it CommonJS-style to avoid the
// esModuleInterop dependency the workspace's tsconfig.base.json does not enable.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const SwaggerParser: typeof import('@apidevtools/swagger-parser') = require('@apidevtools/swagger-parser');

const SPEC_PATH = path.resolve(__dirname, '..', 'spec', 'openapi.yaml');

describe('OpenAPI spec — structural validation', () => {
  it('spec/openapi.yaml exists on disk', () => {
    expect(fs.existsSync(SPEC_PATH)).toBe(true);
  });

  it('parses + validates against OpenAPI 3.0 (swagger-parser validate)', async () => {
    // validate() runs both syntactic (YAML) and semantic (OpenAPI 3.x rules) checks.
    const api = (await SwaggerParser.validate(SPEC_PATH)) as OpenAPIV3.Document;
    expect(api.openapi).toMatch(/^3\./);
    expect(api.info).toBeDefined();
    expect(api.info.title).toBeTruthy();
    expect(api.paths).toBeDefined();
  });

  it('dereferences all $refs cleanly (no dangling pointers)', async () => {
    const api = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
    // After dereference, no $ref strings should remain anywhere in the doc.
    const serialized = JSON.stringify(api);
    expect(serialized).not.toContain('"$ref"');
  });

  it('declares at least one path operation', async () => {
    const api = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
    const paths = api.paths ?? {};
    const pathCount = Object.keys(paths).length;
    expect(pathCount).toBeGreaterThan(0);
  });

  it('lists currently-implemented routes that match apps/api/src/main.ts', async () => {
    const api = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
    const paths = api.paths ?? {};
    // These four routes are wired to live handlers per Step #2's acceptance.
    // Drift here means the spec no longer reflects the running Functions app.
    expect(paths['/cooks']).toBeDefined();
    expect(paths['/cooks']?.get).toBeDefined();
    expect(paths['/cooks']?.post).toBeDefined();
    expect(paths['/temperatures/current/{deviceId}']).toBeDefined();
    expect(paths['/temperatures/current/{deviceId}']?.get).toBeDefined();
    expect(paths['/devices']).toBeDefined();
    expect(paths['/devices']?.get).toBeDefined();
    // HAR-20 (MG-80): get and patch are live. HAR-145: POST /devices is gone;
    // a device is owned only through POST /devices/claim.
    expect(paths['/devices']?.post).toBeUndefined();
    expect(paths['/devices/claim']?.post).toBeDefined();
    expect(paths['/devices/{id}']?.get).toBeDefined();
    expect(paths['/devices/{id}']?.patch).toBeDefined();
    for (const operation of [
      paths['/devices/claim']?.post,
      paths['/devices/{id}']?.get,
      paths['/devices/{id}']?.patch,
    ]) {
      expect(operation?.description ?? '').not.toMatch(/NOT YET IMPLEMENTED/);
    }
    // Identity comes only from the principal: no userId parameter anywhere.
    const deviceParams = [
      ...(paths['/devices']?.get?.parameters ?? []),
      ...(paths['/devices/claim']?.post?.parameters ?? []),
    ] as OpenAPIV3.ParameterObject[];
    expect(deviceParams.map(param => param.name)).not.toContain('userId');
    expect(deviceParams.map(param => param.name)).not.toContain('x-user-id');

    // HAR-28 (MG-79 part 1): the current reading is real, behind ownership.
    const current = paths['/temperatures/current/{deviceId}']?.get;
    expect(current?.description ?? '').not.toMatch(/NOT YET IMPLEMENTED/);
    expect(Object.keys(current?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '404',
      '500',
    ]);
    const currentOk = current?.responses?.['200'] as OpenAPIV3.ResponseObject;
    const currentMissing = current?.responses?.['404'] as OpenAPIV3.ResponseObject;
    expect(currentOk.headers?.['x-meatgeek-request-charge']).toBeDefined();
    expect(currentMissing.headers?.['x-meatgeek-request-charge']).toBeDefined();
    expect(currentMissing.description).toMatch(/DEVICE_NOT_FOUND/);
    expect(currentMissing.description).toMatch(/NO_READINGS/);
    expect(current?.description).toMatch(/iothub-connection-device-id/);
    expect(
      ((current?.parameters ?? []) as OpenAPIV3.ParameterObject[]).map(param => param.name)
    ).toEqual(['deviceId']);

    // HAR-35 (MG-79 part 2): the history page is real, behind ownership.
    const history = paths['/temperatures/history']?.get;
    expect(history).toBeDefined();
    expect(history?.operationId).toBe('getTemperatureHistory');
    expect(history?.description ?? '').not.toMatch(/NOT YET IMPLEMENTED/);
    expect(history?.description).toMatch(/iothub-enqueuedtime/);
    expect(history?.description).toMatch(/ascending/);
    expect(Object.keys(history?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '404',
      '500',
    ]);
    const historyOk = history?.responses?.['200'] as OpenAPIV3.ResponseObject;
    const historyMissing = history?.responses?.['404'] as OpenAPIV3.ResponseObject;
    expect(historyOk.headers?.['x-meatgeek-request-charge']).toBeDefined();
    expect(historyMissing.headers?.['x-meatgeek-request-charge']).toBeDefined();
    expect(historyMissing.description).toMatch(/DEVICE_NOT_FOUND/);
    expect(
      ((history?.parameters ?? []) as OpenAPIV3.ParameterObject[]).map(param => param.name)
    ).toEqual(['deviceId', 'cookId', 'startTime', 'endTime', 'limit', 'continuationToken']);
    // HAR-75: paged by continuation token; no total, no offset.
    const historyBody = (historyOk.content?.['application/json']?.schema ??
      {}) as OpenAPIV3.SchemaObject;
    expect(Object.keys(historyBody.properties ?? {}).sort()).toEqual([
      'continuationToken',
      'hasMore',
      'limit',
      'readings',
    ]);

    // HAR-75: one of the caller's cooks.
    const getCook = paths['/cooks/{cookId}']?.get;
    expect(getCook?.operationId).toBe('getCook');
    expect(Object.keys(getCook?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '404',
      '500',
    ]);
    const cookMissing = getCook?.responses?.['404'] as OpenAPIV3.ResponseObject;
    expect(cookMissing.description).toMatch(/NOT_FOUND/);
    expect(cookMissing.headers?.['x-meatgeek-request-charge']).toBeDefined();

    // HAR-27 (MG-81): the caller's profile, identity from the principal only.
    expect(paths['/users/me']?.get).toBeDefined();
    expect(paths['/users/me']?.put).toBeDefined();
    const userOperations = [paths['/users/me']?.get, paths['/users/me']?.put];
    for (const operation of userOperations) {
      expect(operation?.description ?? '').not.toMatch(/NOT YET IMPLEMENTED/);
      const names = ((operation?.parameters ?? []) as OpenAPIV3.ParameterObject[]).map(
        param => param.name
      );
      expect(names).not.toContain('userId');
      expect(names).not.toContain('x-user-id');
    }
    expect(Object.keys(paths['/users/me']?.put?.responses ?? {}).sort()).toEqual([
      '200',
      '201',
      '400',
      '401',
      '409',
      '500',
    ]);
    expect(Object.keys(paths['/users/me']?.get?.responses ?? {}).sort()).toEqual([
      '200',
      '401',
      '404',
      '500',
    ]);

    // HAR-36 (MG-82): the five recipes routes, identity from the principal only.
    const recipeOperations: Array<[string, OpenAPIV3.OperationObject | undefined, string[]]> = [
      ['GET /recipes', paths['/recipes']?.get, ['200', '400', '401', '500']],
      ['POST /recipes', paths['/recipes']?.post, ['201', '400', '401', '500']],
      ['GET /recipes/{id}', paths['/recipes/{id}']?.get, ['200', '400', '401', '404', '500']],
      [
        'PATCH /recipes/{id}',
        paths['/recipes/{id}']?.patch,
        ['200', '400', '401', '404', '409', '500'],
      ],
      ['DELETE /recipes/{id}', paths['/recipes/{id}']?.delete, ['204', '400', '401', '404', '500']],
    ];
    for (const [route, operation, statuses] of recipeOperations) {
      expect({ route, defined: operation !== undefined }).toEqual({ route, defined: true });
      expect(operation?.tags).toEqual(['recipes']);
      expect(operation?.description ?? '').not.toMatch(/NOT YET IMPLEMENTED/);
      expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(statuses);
      const names = ((operation?.parameters ?? []) as OpenAPIV3.ParameterObject[]).map(
        param => param.name
      );
      expect(names).not.toContain('userId');
      expect(names).not.toContain('x-user-id');
      const ok = operation?.responses?.[statuses[0]] as OpenAPIV3.ResponseObject;
      expect(ok.headers?.['x-meatgeek-request-charge']).toBeDefined();
    }
    // HAR-66: start and stop answer 503 DEVICE_TWIN_UPDATE_FAILED when the
    // cook was written but the device twin was not updated.
    for (const operation of [paths['/cooks']?.post, paths['/cooks/{cookId}/stop']?.post]) {
      const unavailable = operation?.responses?.['503'] as OpenAPIV3.ResponseObject | undefined;
      expect(unavailable?.description).toMatch(/DEVICE_TWIN_UPDATE_FAILED/);
      expect(unavailable?.headers?.['x-meatgeek-request-charge']).toBeDefined();
      const body = unavailable?.content?.['application/json']?.schema as OpenAPIV3.SchemaObject;
      expect(body.required).toEqual(['error', 'message', 'cookId', 'reason', 'requestId']);
      expect((body.properties?.['error'] as OpenAPIV3.SchemaObject).enum).toEqual([
        'DEVICE_TWIN_UPDATE_FAILED',
      ]);
      const reason = new RegExp(
        (body.properties?.['reason'] as OpenAPIV3.SchemaObject).pattern ?? '^$'
      );
      for (const code of [
        'iothub_patch_twin_status_412',
        'iothub_get_twin_failed',
        'iothub_configuration_failed',
        'iothub_failure',
        'cosmos_active_cook_read_failed',
        'device_twin_sync_contended',
        'device_twin_sync_failed',
      ]) {
        expect(code).toMatch(reason);
      }
    }
    const recipeMissing = paths['/recipes/{id}']?.get?.responses?.[
      '404'
    ] as OpenAPIV3.ResponseObject;
    expect(recipeMissing.description).toMatch(/RECIPE_NOT_FOUND/);
    expect(recipeMissing.headers?.['x-meatgeek-request-charge']).toBeDefined();
  });

  it('every operation has a unique operationId (codegen-friendly)', async () => {
    const api = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
    const paths = api.paths ?? {};
    const seen = new Map<string, string>();
    const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;
    for (const [pathKey, pathItem] of Object.entries(paths)) {
      if (!pathItem) continue;
      const item = pathItem as Record<string, unknown>;
      for (const m of methods) {
        const op = item[m] as OpenAPIV3.OperationObject | undefined;
        if (!op || !op.operationId) continue;
        const where = `${m.toUpperCase()} ${pathKey}`;
        if (seen.has(op.operationId)) {
          throw new Error(
            `Duplicate operationId '${op.operationId}': ${seen.get(op.operationId)} and ${where}`
          );
        }
        seen.set(op.operationId, where);
      }
    }
    // It's fine for some operations to lack an operationId during early drafts;
    // we only assert uniqueness when present. If/when ticket #4 needs full Go
    // codegen, tighten this to "every operation MUST have an operationId."
    expect(seen.size).toBeGreaterThan(0);
  });

  it('every cook event schema declares a required correlation.id field', async () => {
    const api = (await SwaggerParser.dereference(SPEC_PATH)) as OpenAPIV3.Document;
    const schemas = (api.components?.schemas ?? {}) as Record<string, OpenAPIV3.SchemaObject>;
    const cookEvents = ['CookStartedMessage', 'CookStoppedMessage'];
    for (const name of cookEvents) {
      const schema = schemas[name];
      expect({ name, defined: schema !== undefined }).toEqual({ name, defined: true });
      expect(schema.required).toContain('correlation');
      const correlation = schema.properties?.['correlation'] as OpenAPIV3.SchemaObject;
      expect(correlation.required).toEqual(['id']);
    }
  });

  it('describes no operation as NOT YET IMPLEMENTED', () => {
    const offenders: string[] = [];
    const visit = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (
          /\.ya?ml$/.test(entry.name) &&
          fs.readFileSync(full, 'utf8').includes('NOT YET IMPLEMENTED')
        ) {
          offenders.push(path.relative(path.dirname(SPEC_PATH), full));
        }
      }
    };
    visit(path.dirname(SPEC_PATH));
    expect(offenders).toEqual([]);
  });
});
