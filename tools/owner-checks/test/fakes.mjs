// Fakes for the runner's tests: the dev API (as a fetch), simdevice and the
// other commands (as exec), the file system, the terminal and the clock.
import { createApi } from '../lib/api.mjs';

/**
 * An in-memory dev API for one owner. It stands in for GET /devices/{id} (404
 * when not the caller's), POST /devices/claim, GET /cooks (deviceId, status,
 * limit, continuationToken), POST /cooks (409 COOK_ALREADY_ACTIVE with
 * activeCookId) and POST /cooks/{cookId}/stop (200 also when already stopped),
 * as libs/api-specs/spec/paths/ describes them. `devices` are the owner's other
 * Devices (a real Pi): GET /devices lists them after owner-sim-1, and GET and
 * PATCH /devices/{id} read and change them. Each status in `patchFail` answers
 * one PATCH, in order, before the PATCHes that succeed.
 */
export function fakeApi({
  owned = false,
  claimStatus = 201,
  tokens = ['t1', 't2'],
  devices = [],
} = {}) {
  const state = {
    owned,
    devices: new Map(devices.map(d => [d.id, structuredClone(d)])),
    patches: [],
    patchFail: [],
    cooks: new Map(),
    calls: [],
    tokensIssued: 0,
    claimStatus,
    expireToken: null,
  };
  let n = 0;
  const reply = (status, body) => ({
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  async function fetch(url, init) {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/api/, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push(`${init.method} ${p}${u.search}`);
    if (init.headers.authorization === `Bearer ${state.expireToken}`)
      return reply(401, { error: 'expired' });
    if (init.method === 'GET' && p === '/devices/owner-sim-1')
      return state.owned ? reply(200, { id: 'owner-sim-1' }) : reply(404, {});
    if (init.method === 'GET' && p === '/devices') {
      const sim = state.owned ? [{ id: 'owner-sim-1', name: 'Sim smoker' }] : [];
      return reply(200, { devices: [...sim, ...state.devices.values()] });
    }
    const device = /^\/devices\/([^/]+)$/.exec(p);
    if (device && state.devices.has(decodeURIComponent(device[1]))) {
      const d = state.devices.get(decodeURIComponent(device[1]));
      if (init.method === 'GET') return reply(200, d);
      if (init.method === 'PATCH') {
        state.patches.push({ id: d.id, body });
        // As update-device.ts: an unknown unit is a 400 (device-requests.ts),
        // and the patch merges over the stored configuration, filling the rest
        // from DEFAULT_DEVICE_CONFIGURATION (devices-repository.ts).
        const u = body?.configuration?.temperatureUnit;
        if (u !== undefined && u !== 'fahrenheit' && u !== 'celsius')
          return reply(400, {
            error: 'configuration.temperatureUnit must be fahrenheit or celsius',
          });
        if (state.patchFail.length) return reply(state.patchFail.shift(), { error: 'x' });
        d.configuration = {
          temperatureUnit: 'fahrenheit',
          pollingInterval: 30,
          ...d.configuration,
          ...body.configuration,
        };
        return reply(200, d);
      }
    }
    if (init.method === 'POST' && p === '/devices/claim') {
      state.claims = [...(state.claims ?? []), body];
      if (state.claimStatus === 201) state.owned = true;
      return reply(state.claimStatus, {});
    }
    if (init.method === 'GET' && p === '/cooks') {
      // Like the route: filters on deviceId and status, pages by continuationToken.
      const q = u.searchParams;
      const all = [...state.cooks.values()].filter(
        c => c.status === q.get('status') && c.deviceId === q.get('deviceId')
      );
      const from = Number(q.get('continuationToken') ?? 0);
      const size = Math.min(Number(q.get('limit')), state.pageSize ?? 100);
      const hasMore = from + size < all.length;
      return reply(200, {
        cooks: all.slice(from, from + size),
        limit: size,
        hasMore,
        ...(hasMore && { continuationToken: String(from + size) }),
      });
    }
    if (init.method === 'POST' && p === '/cooks') {
      const active = [...state.cooks.values()].find(
        c => c.status === 'active' && c.deviceId === body.deviceId
      );
      if (active) return reply(409, { error: 'COOK_ALREADY_ACTIVE', activeCookId: active.id });
      const cook = { ...body, status: 'active', n: ++n };
      state.cooks.set(body.id, cook);
      return reply(201, cook);
    }
    const stop = /^\/cooks\/([^/]+)\/stop$/.exec(p);
    if (init.method === 'POST' && stop) {
      const cook = state.cooks.get(decodeURIComponent(stop[1]));
      if (!cook) return reply(404, {});
      cook.status = 'completed';
      return reply(200, cook);
    }
    return reply(500, { error: `fake API has no ${init.method} ${p}` });
  }
  const api = createApi({
    baseUrl: 'https://dev.example/api',
    getToken: async () => tokens[state.tokensIssued++],
    fetch,
  });
  return { api, state, active: () => [...state.cooks.values()].filter(c => c.status === 'active') };
}

/**
 * The commands the runner runs. `missing` lists tools that are not installed;
 * `fail` maps "cmd firstArg" to a failing result. simdevice answers like the
 * real one: its twin line carries the active cook of `apiState`.
 */
export function fakeShell({ apiState, missing = [], fail = {}, files = {} } = {}) {
  const calls = [];
  const sims = [];
  const fsState = { ...files };
  function result(cmd, args) {
    const name = cmd.split('/').pop();
    const key = `${name} ${args[0] ?? ''}`.trim();
    if (missing.includes(name)) return { code: 127, stdout: '', stderr: 'not found' };
    if (fail[key]) return fail[key];
    if (name === 'az' && args[0] === 'iot') return { code: 0, stdout: '0ne00TEST\n', stderr: '' };
    if (name === 'simdevice' && args[0] === 'identity')
      return { code: 0, stdout: '-----BEGIN CERTIFICATE-----\n', stderr: '' };
    if (name === 'simdevice' && args[0] === 'claim-code') {
      return {
        code: 0,
        stdout:
          '{"deviceId":"owner-sim-1","state":"unclaimed","claimCode":"7K3M-9QXR-2HTV","expiresAt":"x"}\n',
        stderr: '',
      };
    }
    if (name === 'go' && args[0] === 'build')
      fsState['/repo/apps/data-pusher/dist/simdevice'] = 100;
    if (name === 'gh' && args[0] === 'issue')
      return { code: 0, stdout: 'https://github.com/o/r/issues/999\n', stderr: '' };
    if (name === 'simdevice') {
      const active = apiState
        ? [...apiState.cooks.values()].find(c => c.status === 'active')
        : undefined;
      return {
        code: 0,
        stdout: `{"event":"twin","desired":{"activeCookId":${JSON.stringify(active?.id ?? null)}}}\n`,
        stderr: '',
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  }
  return {
    calls,
    sims,
    files: fsState,
    exec: async (cmd, args, opts = {}) => {
      calls.push([cmd.split('/').pop(), ...args].join(' '));
      return result(cmd, args, opts);
    },
    runSim: async (cmd, args, opts = {}) => {
      opts.signal?.throwIfAborted();
      sims.push(args.join(' '));
      return result(cmd, args, opts);
    },
    fs: {
      exists: p => p in fsState,
      mtimeMs: p => fsState[p],
      newestSourceMtimeMs: () => fsState.newestSource ?? 50,
      mkdir: () => {},
      writeFile: (p, s) => {
        fsState[p] = s;
      },
    },
  };
}

/** A ctx over the fakes; `answers` are the owner's replies in order (null: no answer in time). */
export function fakeCtx({ shell, answers = [], onSleep } = {}) {
  const out = [];
  const asked = [];
  const aborter = new AbortController();
  let uuid = 0;
  const ctx = {
    root: '/repo',
    deviceId: 'owner-sim-1',
    stateDir: '/home/o/.meatgeek/owner-sim-1',
    resourceGroup: 'meatgeek-v2-dev-rg',
    webUrl: 'https://web.example',
    signal: aborter.signal,
    out: l => out.push(l),
    exec: shell.exec,
    runSim: shell.runSim,
    fs: shell.fs,
    sleep: async (ms, { signal } = {}) => {
      signal?.throwIfAborted();
      ctx.slept = (ctx.slept ?? 0) + ms;
      onSleep?.(aborter);
      signal?.throwIfAborted();
    },
    ask: async (prompt, { signal } = {}) => {
      signal?.throwIfAborted();
      asked.push(prompt);
      if (prompt.startsWith('Press Enter')) return '';
      if (!answers.length) throw new Error(`unexpected question: ${prompt}`);
      return answers.shift();
    },
    now: () => new Date('2026-12-02T18:30:00Z'),
    uuid: () => `00000000-0000-4000-8000-00000000000${++uuid}`,
  };
  return { ctx, out, asked, aborter };
}
