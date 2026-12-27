#!/usr/bin/env node
// Drive the MeatGeek web app in a real Chromium against the real dev API and SignalR.
// Only login.microsoftonline.com is substituted: it hands MSAL a real access token for the
// API (verify.sh token: the agent run's VERIFY_TOKEN_COMMAND, VERIFY_ACCESS_TOKEN, or the
// owner's `az`), plus an unsigned id token for the same caller, so the app signs in without
// the Microsoft pages (which need a password and MFA). Every other request is real.
//
//   node web.mjs <journey.mjs> [--base http://localhost:4200] [--headed]
//
// The journey module's default export gets { page, shot, step, api, user, evidenceDir }
// and runs after sign-in, on the Devices page. Evidence goes to $VERIFY_EVIDENCE_DIR.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const { chromium } = createRequire(resolve(repo, 'package.json'))('@playwright/test');

const args = process.argv.slice(2);
const journeyPath = args.find(a => !a.startsWith('--'));
const flag = name => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
if (!journeyPath) {
  console.error('usage: node web.mjs <journey.mjs> [--base URL] [--headed]');
  process.exit(2);
}
const base = option('--base', 'http://localhost:4200').replace(/\/+$/, '');
// Each journey writes to its own folder, so several journeys in one run keep all their evidence.
const evidenceDir = process.env.VERIFY_EVIDENCE_DIR
  ? resolve(process.env.VERIFY_EVIDENCE_DIR, basename(journeyPath, '.mjs'))
  : undefined;
if (!evidenceDir) {
  console.error(
    'VERIFY_EVIDENCE_DIR is not set: run `verify.sh run-dir` and export what it prints.'
  );
  process.exit(2);
}
// An earlier attempt of this journey in this run is kept as <journey>.<UTC time>, not
// overwritten: a failed drive's evidence outlives the retry.
if (existsSync(evidenceDir) && readdirSync(evidenceDir).length) {
  renameSync(evidenceDir, `${evidenceDir}.${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`);
}
mkdirSync(evidenceDir, { recursive: true });
const log = line => {
  console.log(line);
  appendFileSync(resolve(evidenceDir, 'steps.log'), `${new Date().toISOString()} ${line}\n`);
};

// A Vercel preview sits behind Deployment Protection: run web.mjs under with-vercel-bypass,
// and the bypass header goes to the preview's own origin only, never to the API or sign-in.
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const bypassHeaders = bypass ? { 'x-vercel-protection-bypass': bypass } : {};
const config = await (await fetch(`${base}/config.json`, { headers: bypassHeaders })).json();
const verifySh = resolve(repo, '.claude/skills/verify-meatgeek/scripts/verify.sh');
const fetchToken = () => execFileSync(verifySh, ['token'], { encoding: 'utf8' }).trim();
let accessToken = fetchToken();
let tokenAt = Date.now();
// A fresh token for api(): the agent run's command caches its own; az is asked again after 30 min.
const currentToken = () => {
  if (Date.now() - tokenAt > 30 * 60_000) {
    accessToken = fetchToken();
    tokenAt = Date.now();
  }
  return accessToken;
};
const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
// An app-only token (the pipeline agent's identity) names no person: it signs in as "Verify agent".
const appOnly = !(claims.name || claims.upn || claims.preferred_username || claims.unique_name);
const user = {
  oid: claims.oid,
  tid: claims.tid,
  name: appOnly ? 'Verify agent' : (claims.name ?? claims.upn),
  upn: appOnly
    ? `agent-verify@${claims.tid}`
    : (claims.upn ?? claims.unique_name ?? claims.preferred_username ?? claims.email),
};
if (user.tid !== config.tenantId) {
  console.error(
    `The token is for tenant ${user.tid}; the app's tenant is ${config.tenantId}. Run az login --tenant ${config.tenantId}.`
  );
  process.exit(2);
}
const expiresIn = Math.max(60, claims.exp - Math.floor(Date.now() / 1000));

const LOGIN = 'https://login.microsoftonline.com';
const tenantBase = `${LOGIN}/${config.tenantId}`;
const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const clientInfo = b64({ uid: user.oid, utid: user.tid });
const codes = new Map();
const cors = route => ({
  'access-control-allow-origin': route.request().headers()['origin'] ?? '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
});
const json = (route, status, body) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    headers: cors(route),
    body: JSON.stringify(body),
  });
const idToken = nonce => {
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    ver: '2.0',
    iss: `${tenantBase}/v2.0`,
    aud: config.clientId,
    iat: now,
    nbf: now,
    exp: now + expiresIn,
    sub: user.oid,
    oid: user.oid,
    tid: user.tid,
    name: user.name,
    preferred_username: user.upn,
    ...(nonce ? { nonce } : {}),
  })}.`;
};

async function signInStandIn(route) {
  const req = route.request();
  const url = new URL(req.url());
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors(route) });
  if (url.pathname.endsWith('/.well-known/openid-configuration')) {
    return json(route, 200, {
      issuer: `${tenantBase}/v2.0`,
      authorization_endpoint: `${tenantBase}/oauth2/v2.0/authorize`,
      token_endpoint: `${tenantBase}/oauth2/v2.0/token`,
      end_session_endpoint: `${tenantBase}/oauth2/v2.0/logout`,
      jwks_uri: `${tenantBase}/discovery/v2.0/keys`,
      response_modes_supported: ['query', 'fragment', 'form_post'],
      response_types_supported: ['code'],
      scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      subject_types_supported: ['pairwise'],
      id_token_signing_alg_values_supported: ['RS256'],
      cloud_instance_name: 'microsoftonline.com',
    });
  }
  if (url.pathname === '/common/discovery/instance') {
    return json(route, 200, {
      tenant_discovery_endpoint: `${tenantBase}/v2.0/.well-known/openid-configuration`,
      'api-version': '1.1',
      metadata: [
        {
          preferred_network: 'login.microsoftonline.com',
          preferred_cache: 'login.windows.net',
          aliases: ['login.microsoftonline.com', 'login.windows.net', 'login.microsoft.com'],
        },
      ],
    });
  }
  if (url.pathname.endsWith('/oauth2/v2.0/authorize')) {
    const p = url.searchParams;
    const code = `verify-${randomUUID()}`;
    codes.set(code, {
      nonce: p.get('nonce'),
      challenge: p.get('code_challenge'),
      redirect: p.get('redirect_uri'),
    });
    const back = new URLSearchParams({
      code,
      state: p.get('state'),
      client_info: clientInfo,
      session_state: randomUUID(),
    });
    const sep = p.get('response_mode') === 'query' ? '?' : '#';
    return route.fulfill({
      status: 302,
      headers: { location: `${p.get('redirect_uri')}${sep}${back}` },
    });
  }
  if (url.pathname.endsWith('/oauth2/v2.0/token') && req.method() === 'POST') {
    const body = new URLSearchParams(req.postData() ?? '');
    let nonce;
    if (body.get('grant_type') === 'authorization_code') {
      const issued = codes.get(body.get('code'));
      const challenge = createHash('sha256')
        .update(body.get('code_verifier') ?? '')
        .digest('base64url');
      if (!issued || issued.challenge !== challenge)
        return json(route, 400, { error: 'invalid_grant' });
      codes.delete(body.get('code'));
      nonce = issued.nonce;
    }
    return json(route, 200, {
      token_type: 'Bearer',
      scope: config.apiScope,
      expires_in: expiresIn,
      ext_expires_in: expiresIn,
      access_token: currentToken(),
      refresh_token: `verify-refresh-${randomUUID()}`,
      id_token: idToken(nonce),
      client_info: clientInfo,
    });
  }
  log(`sign-in stand-in: unexpected ${req.method()} ${req.url()}`);
  return json(route, 404, { error: 'not_found' });
}

const browser = await chromium.launch({ headless: !flag('--headed') });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.route(`${LOGIN}/**`, signInStandIn);
if (bypass) {
  await context.route(`${new URL(base).origin}/**`, route =>
    route.continue({ headers: { ...route.request().headers(), ...bypassHeaders } })
  );
}
const page = await context.newPage();
const consoleErrors = [];
page.on('console', m => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', e => consoleErrors.push(String(e)));
const apiCalls = [];
page.on('response', r => {
  if (r.url().startsWith(config.apiBaseUrl))
    apiCalls.push(
      `${r.request().method()} ${r.status()} ${r.url().slice(config.apiBaseUrl.length)}`
    );
});

let shots = 0;
const shot = async name => {
  const stem = `${String(++shots).padStart(2, '0')}-${name}`;
  await page.screenshot({ path: resolve(evidenceDir, `${stem}.png`), fullPage: true });
  writeFileSync(
    resolve(evidenceDir, `${stem}.aria.yml`),
    await page.locator('body').ariaSnapshot()
  );
  log(`evidence ${stem} at ${page.url()}`);
};
const step = text => log(`STEP ${text}`);
const api = async (method, path, body) => {
  const res = await fetch(`${config.apiBaseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${currentToken()}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

let failed = false;
try {
  step(`open ${base} as ${user.upn}`);
  if (bypass) {
    // The redirect back from sign-in is a navigation the route above does not reach, so
    // Vercel's bypass cookie covers the session; then open the bare URL, which no shot names.
    const setCookie = new URL(base);
    setCookie.searchParams.set('x-vercel-protection-bypass', bypass);
    setCookie.searchParams.set('x-vercel-set-bypass-cookie', 'true');
    await page.goto(setCookie.href);
  }
  await page.goto(base);
  await page.getByRole('heading', { name: 'Sign in to MeatGeek' }).waitFor();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('banner').getByText(user.name, { exact: false }).waitFor();
  step('signed in');
  const journey = await import(pathToFileURL(resolve(journeyPath)).href);
  await journey.default({ page, shot, step, api, user, evidenceDir, base, config });
  log('RESULT PASS');
} catch (error) {
  failed = true;
  log(`RESULT FAIL ${error?.message?.split('\n')[0] ?? error}`);
  await shot('failure').catch(() => {});
} finally {
  writeFileSync(resolve(evidenceDir, 'api-calls.log'), apiCalls.join('\n') + '\n');
  writeFileSync(resolve(evidenceDir, 'console-errors.log'), consoleErrors.join('\n') + '\n');
  await browser.close();
}
// Evidence is meant to be attached to pull requests: a token in it (a JWT starts eyJ) fails the
// run and the evidence is deleted, never kept.
const leaked = readdirSync(evidenceDir, { recursive: true }).filter(f => {
  try {
    return /eyJ[A-Za-z0-9_-]{20,}/.test(readFileSync(resolve(evidenceDir, String(f)), 'latin1'));
  } catch {
    return false;
  }
});
if (leaked.length) {
  rmSync(evidenceDir, { recursive: true, force: true });
  console.error(`RESULT FAIL a token was found in the evidence (${leaked.join(', ')}): deleted it`);
  process.exit(1);
}
process.exit(failed ? 1 : 0);
