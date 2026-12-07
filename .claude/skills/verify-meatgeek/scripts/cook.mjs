// A journey's cleanup stop. A 503 DEVICE_TWIN_UPDATE_FAILED means the Cook was stopped but
// the Device's twin still names it as active (seen on dev 2026-12-07 while IoT Hub hung): the
// next Readings would carry a stopped Cook. The API's answer says to retry the same request, so
// this does, a few times, and says plainly when the twin is still left stale.
const ATTEMPTS = 6;
const PAUSE_MS = 5_000;

export async function stopCook(api, cookId, step) {
  let r;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    r = await api('POST', `/cooks/${cookId}/stop`);
    if (r.status !== 503 || r.body?.error !== 'DEVICE_TWIN_UPDATE_FAILED') break;
    step(`cleanup: stop ${cookId} answered 503 DEVICE_TWIN_UPDATE_FAILED (attempt ${attempt})`);
    if (attempt < ATTEMPTS) await new Promise(done => setTimeout(done, PAUSE_MS));
  }
  step(`cleanup: stopped ${cookId} through the API (status ${r.status})`);
  if (r.status === 503 && r.body?.error === 'DEVICE_TWIN_UPDATE_FAILED')
    step(
      `cleanup: the Device's twin still names ${cookId}: run verify.sh api POST /cooks/${cookId}/stop until it answers 200`
    );
  return r;
}
