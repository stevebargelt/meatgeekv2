'use strict';

// #595: posts one test span to the dev API's POST /otlp/v1/traces as the
// signed-in caller, the way the iOS app will, and prints its trace id, so it
// can be found in Log Analytics:
//
//   OTelSpans | where TraceId == "<printed trace id>"
//
// Usage (from the repository root, after `az login`):
//   node apps/api/tools/post-test-span.js
// The API URL and scope come from apps/web/public/config.json;
// MEATGEEK_API_BASE_URL overrides the URL. Exits 0 when the API answers 200.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const root = require('@opentelemetry/otlp-transformer/build/src/generated/root');

const config = require(path.join(__dirname, '../../web/public/config.json'));
const baseUrl = process.env.MEATGEEK_API_BASE_URL || config.apiBaseUrl;

const token = execFileSync(
  'az',
  [
    'account',
    'get-access-token',
    '--scope',
    config.apiScope,
    '--query',
    'accessToken',
    '-o',
    'tsv',
  ],
  { encoding: 'utf8' }
).trim();

const traceId = crypto.randomBytes(16);
const startNs = BigInt(Date.now()) * 1000000n;
const str = (key, value) => ({ key, value: { stringValue: value } });
const body = root.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest.encode({
  resourceSpans: [
    {
      resource: {
        attributes: [str('service.name', 'post-test-span'), str('os.name', 'owner-check')],
      },
      scopeSpans: [
        {
          scope: { name: 'post-test-span' },
          spans: [
            {
              traceId,
              spanId: crypto.randomBytes(8),
              name: 'owner check #595',
              kind: 1,
              startTimeUnixNano: startNs.toString(),
              endTimeUnixNano: (startNs + 1000000n).toString(),
              // The first is kept, the second scrubbed.
              attributes: [str('meatgeek.check', '595'), str('user.email', 'scrub-me@example.com')],
            },
          ],
        },
      ],
    },
  ],
}).finish();

fetch(`${baseUrl}/otlp/v1/traces`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-protobuf' },
  body,
})
  .then(async response => {
    console.log(`POST /otlp/v1/traces -> ${response.status}`);
    if (response.status !== 200) console.log(await response.text());
    console.log(`trace id: ${traceId.toString('hex')}`);
    process.exitCode = response.status === 200 ? 0 : 1;
  })
  .catch(error => {
    console.log(`POST /otlp/v1/traces failed: ${error.cause?.code ?? error.message}`);
    process.exitCode = 1;
  });
