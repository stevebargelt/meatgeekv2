import { DeviceTwinError } from './device-twin';
import {
  DEVICE_UNIT_TWIN_MAX_ATTEMPTS,
  TEMPERATURE_UNIT_DESIRED_KEY,
  writeTemperatureUnit,
} from './device-unit-twin';
import { FakeTwinHub } from './fake-device-twin.testing';

const DEVICE_ID = 'smoker-1';

describe('#1009: writeTemperatureUnit puts the Device unit in the twin', () => {
  it('names the desired property the data-pusher reads', () => {
    expect(TEMPERATURE_UNIT_DESIRED_KEY).toBe('temperatureUnit');
  });

  it('patches desired.temperatureUnit under the etag it read, and leaves the cook properties alone', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID, { activeCookId: 'cook-1' });

    const outcome = await writeTemperatureUnit(hub, DEVICE_ID, 'celsius');

    expect(outcome).toBe('patched');
    expect(hub.patches).toEqual([
      { deviceId: DEVICE_ID, desired: { temperatureUnit: 'celsius' }, etag: 'etag-1' },
    ]);
    expect(hub.desired(DEVICE_ID)).toEqual({ activeCookId: 'cook-1', temperatureUnit: 'celsius' });
  });

  it('changes a twin that names the other unit', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID, { temperatureUnit: 'celsius' });

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'fahrenheit')).toBe('patched');
    expect(hub.desired(DEVICE_ID)).toEqual({ temperatureUnit: 'fahrenheit' });
  });

  it('sends no PATCH when the twin already names the unit', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID, { temperatureUnit: 'celsius' });

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).toBe('unchanged');
    expect(hub.patches).toEqual([]);
  });

  it('answers noTwin for a Device with no IoT Hub identity', async () => {
    const hub = new FakeTwinHub();

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).toBe('noTwin');
    expect(hub.patches).toEqual([]);
  });

  it('answers noTwin when the device is deleted between the read and the write', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID);
    hub.failNext('patch_twin', 404);

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).toBe('noTwin');
  });

  it('reads again after a 412 and patches under the new etag', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID);
    hub.beforePatch = () => hub.forceWrite(DEVICE_ID, { activeCookId: 'cook-2' });

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).toBe('patched');
    expect(hub.patches.map(patch => patch.etag)).toEqual(['etag-1', 'etag-2']);
    expect(hub.desired(DEVICE_ID)).toEqual({ activeCookId: 'cook-2', temperatureUnit: 'celsius' });
  });

  it('stops when another writer already set the unit it wanted', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID);
    hub.beforePatch = () => hub.forceWrite(DEVICE_ID, { temperatureUnit: 'celsius' });

    expect(await writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).toBe('unchanged');
    expect(hub.patches).toHaveLength(1);
  });

  it(`gives up with the 412 after ${DEVICE_UNIT_TWIN_MAX_ATTEMPTS} lost races`, async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID);
    for (let i = 0; i < DEVICE_UNIT_TWIN_MAX_ATTEMPTS; i++) {
      hub.failNext('patch_twin', 412);
    }

    await expect(writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).rejects.toMatchObject({
      code: 'iothub_patch_twin_status_412',
    });
    expect(hub.patches).toHaveLength(DEVICE_UNIT_TWIN_MAX_ATTEMPTS);
    expect(DEVICE_UNIT_TWIN_MAX_ATTEMPTS).toBe(3);
  });

  it('throws the DeviceTwinError of a failed read or write', async () => {
    const hub = new FakeTwinHub().addDevice(DEVICE_ID);
    hub.failNext('get_twin', 503);
    await expect(writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).rejects.toEqual(
      new DeviceTwinError('get_twin', 503)
    );

    hub.failNext('patch_twin', 500);
    await expect(writeTemperatureUnit(hub, DEVICE_ID, 'celsius')).rejects.toMatchObject({
      code: 'iothub_patch_twin_status_500',
    });
  });
});
