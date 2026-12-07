#!/usr/bin/env node
// Self-test for check-operations.mjs: its parsers, its scopes and its matching, on small inputs.
// Exits 0 only when every case gives the expected answer.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  apiElementText,
  checkOperations,
  clientEdgesText,
  iosCalls,
  pathItemOperations,
  pathRefs,
  statementAt,
  webCalls,
} from './check-operations.mjs';

const openapi = `
openapi: 3.0.3
paths:
  /cooks:
    $ref: './paths/cooks.yaml#/cooks-collection'
  /cooks/{cookId}:
    $ref: './paths/cooks.yaml#/cook-item'
components: {}
`;
const cooksYaml = `
# comment
cooks-collection:
  parameters: []
  get:
    operationId: listCooks
    responses: {}
  post:
    operationId: startCook
cook-item:
  get:
    operationId: getCook
`;
const model = `
model {
  meatgeek = system 'MeatGeek' {
    cloud = area 'cloud' {
      api = app 'Functions API' {
        description '''
          The device twin's desired cook; startCook writes it. A { in prose.
        '''
        cooks = component 'cooks' {
          description 'GET /cooks/{cookId}. Operations: listCooks, getCook.'
        }
      }
      other = app 'other' {
        description 'exportTraces lives here, not on the API'
      }
    }
    web = webapp 'Web' {}
    mobile = mobileapp 'iOS' {}

    // the web's calls: one comment with an apostrophe's worth of trouble {
    web.cooks -> cloud.api.cooks 'GET /cooks/{cookId}' {
      description 'Operations: getCook.'
    }
    web.cooks -> cloud.other 'listCooks, but not to the API'
    mobile.cooks -[event]-> cloud.api.cooks 'GET /cooks; listCooks'
  }
}
`;
const op = (operationId, method, path) => ({
  operationId,
  method,
  path,
  from: 'spec/paths/cooks.yaml:1',
});
const operations = [
  op('listCooks', 'get', '/cooks'),
  op('startCook', 'post', '/cooks'),
  op('getCook', 'get', '/cooks/{cookId}'),
];
const inputs = (over = {}) => ({
  model,
  operations,
  webCalls: [{ method: 'get', path: '/cooks/{cookId}', from: 'web.tsx:1' }],
  iosCalls: [{ operationId: 'listCooks', from: 'Cooks.swift:1' }],
  allowlist: {},
  ...over,
});

const cases = [
  [
    'the contract: each path $ref, then each method operationId of that path item',
    () => {
      assert.deepEqual(pathRefs(openapi), [
        { path: '/cooks', file: './paths/cooks.yaml', key: 'cooks-collection' },
        { path: '/cooks/{cookId}', file: './paths/cooks.yaml', key: 'cook-item' },
      ]);
      assert.deepEqual(
        pathItemOperations(cooksYaml, 'cooks-collection').map(o => [o.method, o.operationId]),
        [
          ['get', 'listCooks'],
          ['post', 'startCook'],
        ]
      );
      assert.deepEqual(
        pathItemOperations(cooksYaml, 'cook-item').map(o => o.operationId),
        ['getCook']
      );
    },
  ],
  [
    'web calls: a call split over lines and a chained call, with their line numbers',
    () =>
      assert.deepEqual(
        webCalls(
          "api.GET('/devices');\nawait api.POST(\n  '/cooks/{cookId}/stop',\n x);\napi\n  .PATCH(`/devices/{id}`)"
        ),
        [
          { method: 'get', path: '/devices', line: 1 },
          { method: 'post', path: '/cooks/{cookId}/stop', line: 2 },
          { method: 'patch', path: '/devices/{id}', line: 6 },
        ]
      ),
  ],
  [
    'iOS calls: only api.<operationId>( for an operation in the contract',
    () =>
      assert.deepEqual(
        iosCalls(
          'try await api.getCook(path: x)\nmodel.startCook()\napi.perform()\napi\n  .listCooks(query: q)',
          new Set(['getCook', 'startCook', 'listCooks'])
        ).map(c => [c.operationId, c.line]),
        [
          ['getCook', 1],
          ['listCooks', 4],
        ]
      ),
  ],
  [
    'a statement ends at its brace, past braces and apostrophes inside strings and comments',
    () => {
      assert.equal(statementAt("a -> b 'x {y}'\nnext", 0), "a -> b 'x {y}'");
      assert.equal(
        statementAt("a -> b 'it\\'s' {\n  // don't {\n  d '''{ it's '''\n}\nnext", 0),
        "a -> b 'it\\'s' {\n  // don't {\n  d '''{ it's '''\n}"
      );
    },
  ],
  [
    'scopes: the API element holds its components; client edges only those to the API',
    () => {
      const api = apiElementText(model);
      assert.match(api, /listCooks, getCook/);
      assert.doesNotMatch(api, /exportTraces/);
      const web = clientEdgesText(model, 'web');
      assert.match(web, /Operations: getCook/);
      assert.doesNotMatch(web, /listCooks/);
      assert.match(clientEdgesText(model, 'mobile'), /listCooks/);
    },
  ],
  [
    'a clean model passes',
    () => assert.deepEqual(checkOperations(inputs()), { code: 0, lines: [] }),
  ],
  [
    'a contract operation missing from the API fails, naming it and where it was found',
    () => {
      const result = checkOperations(
        inputs({ operations: [...operations, op('exportTraces', 'post', '/otlp/v1/traces')] })
      );
      assert.equal(result.code, 1);
      assert.equal(result.lines.length, 1);
      assert.match(result.lines[0], /api operation 'exportTraces' \(spec\/paths\/cooks\.yaml:1\)/);
    },
  ],
  [
    'a client call missing from its edges fails, naming it and the file that calls it',
    () => {
      const result = checkOperations(
        inputs({
          webCalls: [{ method: 'get', path: '/cooks', from: 'cooks-page.tsx:49' }],
          iosCalls: [{ operationId: 'getCook', from: 'CookModels.swift:454' }],
        })
      );
      assert.equal(result.code, 1);
      assert.match(result.lines[0], /web operation 'listCooks' \(cooks-page\.tsx:49\)/);
      assert.match(result.lines[1], /ios operation 'getCook' \(CookModels\.swift:454\)/);
    },
  ],
  [
    'a web call to a route the contract lacks fails',
    () => {
      const result = checkOperations(
        inputs({ webCalls: [{ method: 'delete', path: '/cooks', from: 'x.tsx:3' }] })
      );
      assert.equal(result.code, 1);
      assert.match(result.lines[0], /DELETE \/cooks \(x\.tsx:3\) is not an operation/);
    },
  ],
  [
    'a whole word is required: getCook in getCookChart does not count',
    () => {
      const result = checkOperations(
        inputs({
          model: model.replace('Operations: getCook.', 'Operations: getCookChart.'),
        })
      );
      assert.equal(result.code, 1);
      assert.match(result.lines[0], /web operation 'getCook'/);
    },
  ],
  [
    'an allowlisted operation passes, in its own scope only',
    () => {
      const extra = op('exportTraces', 'post', '/otlp/v1/traces');
      const calls = { operations: [...operations, extra] };
      assert.equal(
        checkOperations(inputs({ ...calls, allowlist: { 'api:exportTraces': 'reason' } })).code,
        0
      );
      assert.equal(
        checkOperations(inputs({ ...calls, allowlist: { 'web:exportTraces': 'reason' } })).code,
        1
      );
    },
  ],
  [
    'finding no operations, no web calls or no iOS calls exits with an error',
    () => {
      for (const over of [{ operations: [] }, { webCalls: [] }, { iosCalls: [] }]) {
        const result = checkOperations(inputs(over));
        assert.equal(result.code, 2);
        assert.match(result.lines[0], /would pass by finding nothing/);
      }
    },
  ],
  [
    'a model with no API element exits with an error',
    () => assert.equal(checkOperations(inputs({ model: 'model {}' })).code, 2),
  ],
  [
    'npm run check runs this self-test and then the check (the CI architecture-model job runs it)',
    () => {
      const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      const steps = pkg.scripts.check.split('&&').map(s => s.trim());
      const selftest = steps.indexOf('node scripts/selftest-operations.mjs');
      const check = steps.indexOf('node scripts/check-operations.mjs');
      assert.ok(selftest >= 0, 'check does not run selftest-operations.mjs');
      assert.ok(check > selftest, 'check does not run check-operations.mjs after its self-test');
      assert.ok(
        pkg.scripts['check:selftest'].includes('node scripts/selftest-operations.mjs'),
        'check:selftest does not run selftest-operations.mjs'
      );
    },
  ],
];

let failed = 0;
for (const [name, run] of cases) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`);
  }
}
console.log(
  failed ? `selftest-operations: ${failed} failed` : `selftest-operations: ${cases.length} passed`
);
process.exit(failed ? 1 : 0);
