// The dev API, as the owner: every call carries the owner's Entra token (from
// `az account get-access-token`, the Azure CLI client the dev API registration
// pre-authorizes). A 401 fetches a fresh token once and retries, so a sitting
// that outlives the token's hour keeps going.

export class ApiError extends Error {
  constructor(what, res) {
    super(`${what}: HTTP ${res.status} ${JSON.stringify(res.body ?? '')}`);
    this.status = res.status;
    this.body = res.body;
  }
}

export function createApi({ baseUrl, getToken, fetch }) {
  let token;
  async function call(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      token ??= await getToken();
      const res = await fetch(baseUrl.replace(/\/$/, '') + path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = text;
      }
      if (res.status === 401 && attempt === 0) {
        token = undefined;
        continue;
      }
      return { status: res.status, body: json };
    }
  }
  const id = s => encodeURIComponent(s);
  return {
    getDevice: deviceId => call('GET', `/devices/${id(deviceId)}`),
    /** GET /devices: the owner's Devices, as { devices: [...] }. */
    async listDevices() {
      const r = await call('GET', '/devices');
      if (r.status !== 200) throw new ApiError('list your Devices', r);
      return r.body.devices;
    },
    updateDevice: (deviceId, req) => call('PATCH', `/devices/${id(deviceId)}`, req),
    claimDevice: req => call('POST', '/devices/claim', req),
    startCook: req => call('POST', '/cooks', req),
    getCook: cookId => call('GET', `/cooks/${id(cookId)}`),
    async stopCook(cookId) {
      const r = await call('POST', `/cooks/${id(cookId)}/stop`);
      if (r.status !== 200) throw new ApiError(`stop cook ${cookId}`, r);
      return r.body;
    },
    /** Every page of GET /cooks?status=active for the Device. */
    async activeCookIds(deviceId) {
      const ids = [];
      let page = '';
      for (;;) {
        const r = await call(
          'GET',
          `/cooks?deviceId=${id(deviceId)}&status=active&limit=100${page}`
        );
        if (r.status !== 200) throw new ApiError(`list the active cooks on ${deviceId}`, r);
        ids.push(...r.body.cooks.map(c => c.id));
        if (!r.body.hasMore) return ids;
        page = `&continuationToken=${id(r.body.continuationToken)}`;
      }
    },
  };
}
