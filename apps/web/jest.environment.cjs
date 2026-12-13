/* eslint-disable */
// jsdom does not implement the Fetch API, and openapi-fetch builds real
// Request objects. Borrow Node's implementations (Node >= 20) so the API client
// runs unmodified under test; each test still replaces `fetch` with a mock.
const { TestEnvironment } = require('jest-environment-jsdom');

const FROM_NODE = [
  'fetch',
  'Request',
  'Response',
  'Headers',
  'ReadableStream',
  'TextEncoder',
  'TextDecoder',
  'structuredClone',
];

class WebTestEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    for (const name of FROM_NODE) {
      if (typeof this.global[name] === 'undefined') {
        this.global[name] = globalThis[name];
      }
    }
    // jsdom has its own AbortController, which Node's Request refuses as a
    // signal. A browser has one implementation, so use Node's with its Request
    // (#919: the API client aborts an attempt with no answer).
    this.global.AbortController = globalThis.AbortController;
    this.global.AbortSignal = globalThis.AbortSignal;
    // Node's WebCrypto also has `subtle`, which jsdom's lacks and MSAL's
    // initialize needs (bootstrap starts a real instance).
    if (
      typeof this.global.crypto?.randomUUID !== 'function' ||
      typeof this.global.crypto?.subtle === 'undefined'
    ) {
      Object.defineProperty(this.global, 'crypto', {
        value: globalThis.crypto,
        configurable: true,
      });
    }
  }
}

module.exports = WebTestEnvironment;
