import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';

import type { Device, DeviceConfiguration } from '@meatgeekv2/api-interfaces';

import type { AcceptanceApi } from '../lib/proof';
import { defineProofs, ProofFailure } from '../lib/proof';
import { expectSimDeviceExit0, registerSimulatedDevice } from '../lib/telemetry';

/**
 * #1024 (split from #1009) — the temperature unit set on a Device reaches the
 * Device: API → twin → data-pusher → controller.
 *
 * PATCH /devices/{id} copies `configuration.temperatureUnit` into the twin's
 * desired `temperatureUnit` (#1014, device-unit-step.ts). On the Device the
 * data-pusher reads it from the twin and POSTs it to the controller's
 * `set_temperature_unit` command (#1017, internal/unitsync). `simdevice --twin
 * --device-url <url>` (#1018) runs the pusher's own twin and forwarding code
 * against the controller at `<url>`, and prints `{"event":"unit",…}` once that
 * controller confirmed the unit.
 *
 *   1. the simulated device is claimed for the owner;
 *   2. GET /devices/{id} reads its unit, then PATCH sets the other one: 200,
 *      and the answer carries it;
 *   3. `simdevice --twin --count 0 --device-url http://127.0.0.1:<port>`
 *      against a fake controller this proof serves: simdevice prints the twin
 *      line, then the unit line naming the twin's desired unit, which is the
 *      new unit (API → twin; a twin that names none exits 1), and every
 *      set_temperature_unit the fake controller got names it (pusher →
 *      controller);
 *   4. always, whatever failed before: the device's unit is PATCHed back to
 *      what step 2 read.
 *
 * Each failure names the leg it stopped at. The fake controller answers as
 * the device-controller does (deviceapi/unit.go): gobot's 200
 * `{"result":"{\"temperatureUnit\":\"<unit>\"}"}`.
 */

type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

/** The controller's command, relative to the pusher's DEVICE_URL
 *  (unitsync.CommandPath). */
const COMMAND_PATH = '/api/robots/MeatGeekBot/commands/set_temperature_unit';

/** simdevice's own wait for the twin, and again for the controller's answer
 *  (`--timeout`). The twin wait holds DPS too, which took 50 s of a 60 s wait
 *  for the agent's Verification Device (#1024) and over 2 min once (#925).
 *  The runner kills it after both waits. */
const UNIT_TIMEOUT = '3m';
const SIMDEVICE_KILL_MS = 400_000;

/** The fixed code a set_temperature_unit body is shown as: a unit, or what
 *  else it was, never the body's own text. */
const shownUnit = (value: unknown): string =>
  value === 'fahrenheit' || value === 'celsius'
    ? value
    : value === undefined
      ? 'absent'
      : '(not a temperature unit)';

const otherUnit = (unit: TemperatureUnit): TemperatureUnit =>
  unit === 'celsius' ? 'fahrenheit' : 'celsius';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** One set_temperature_unit the fake controller received. */
interface Told {
  readonly path: string;
  readonly temperatureUnit: unknown;
}

/** A stand-in for the device-controller's HTTP API on 127.0.0.1, which
 *  records every request and answers set_temperature_unit as it does. */
interface FakeController {
  readonly url: string;
  readonly told: readonly Told[];
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function startFakeController(): Promise<FakeController> {
  const told: Told[] = [];
  const server: Server = createServer((request, response) => {
    void readBody(request).then(raw => {
      let unit: unknown;
      try {
        const body: unknown = JSON.parse(raw);
        unit = isObject(body) ? body['temperatureUnit'] : undefined;
      } catch {
        unit = undefined;
      }
      told.push({ path: request.url ?? '', temperatureUnit: unit });
      if (request.method !== 'POST' || request.url !== COMMAND_PATH) {
        response.writeHead(404);
        response.end();
        return;
      }
      const result =
        unit === 'fahrenheit' || unit === 'celsius'
          ? { temperatureUnit: unit }
          : { error: 'temperatureUnit must be fahrenheit or celsius' };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ result: JSON.stringify(result) }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake controller is not listening on a TCP port');
  }
  const { port } = address;
  return {
    url: `http://127.0.0.1:${port}`,
    told,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Fail with `message` unless `condition` holds; simdevice output and the
 *  fake controller have no response to attribute a failure to. */
function expectLeg(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new ProofFailure(message);
  }
}

/** PATCH the simulated device's unit: 200, and the answer carries it. */
async function patchUnit(api: AcceptanceApi, unit: TemperatureUnit): Promise<void> {
  const id = api.simulatedDeviceId;
  const response = await api.request<Partial<Device>>({
    method: 'PATCH',
    path: `/devices/${encodeURIComponent(id)}`,
    route: '/devices/{id}',
    body: { configuration: { temperatureUnit: unit } },
  });
  api.expectStatus(response, 200);
  api.check(
    response,
    response.body?.configuration?.temperatureUnit === unit,
    `device.configuration.temperatureUnit is ` +
      `${shownUnit(response.body?.configuration?.temperatureUnit)}, not ${unit}`
  );
}

export default defineProofs('device unit', () => {
  let registered = false;
  /** The unit the device had before this group changed it. */
  let original: TemperatureUnit | undefined;
  /** The unit step 2 set; defined once its PATCH was sent. */
  let target: TemperatureUnit | undefined;

  return [
    {
      name: 'POST /devices/claim claims the simulated device for the owner',
      async run(api: AcceptanceApi) {
        await registerSimulatedDevice(api);
        registered = true;
      },
    },
    {
      name: "PATCH /devices/{id} sets the simulated device's temperature unit to the other unit: 200",
      async run(api: AcceptanceApi) {
        if (!registered) {
          throw new Error('the simulated device was not registered by an earlier proof');
        }
        const id = api.simulatedDeviceId;
        const read = await api.request<Partial<Device>>({
          method: 'GET',
          path: `/devices/${encodeURIComponent(id)}`,
          route: '/devices/{id}',
        });
        api.expectStatus(read, 200);
        // The API's unit for a Device with none stored (unitOfDevice).
        const unit = read.body?.configuration?.temperatureUnit ?? 'fahrenheit';
        api.check(
          read,
          unit === 'fahrenheit' || unit === 'celsius',
          `device.configuration.temperatureUnit is ${shownUnit(unit)}`
        );
        original = unit;
        target = otherUnit(unit);
        await patchUnit(api, target);
        return `${original} → ${target}`;
      },
    },
    {
      name: 'simdevice --twin --count 0 --device-url <fake controller>: the twin names the unit and the controller is told it',
      async run(api: AcceptanceApi) {
        if (target === undefined) {
          throw new Error("the device's unit was not changed by an earlier proof");
        }
        const controller = await startFakeController();
        try {
          const run = await api.runSimDevice(
            ['--twin', '--count', '0', '--timeout', UNIT_TIMEOUT, '--device-url', controller.url],
            { timeoutMs: SIMDEVICE_KILL_MS }
          );
          expectSimDeviceExit0(run);
          const [twin, unitLine, ...rest] = run.messages;
          expectLeg(
            run.unparsedLines === 0 && rest.length === 0 && unitLine !== undefined,
            `simdevice printed ${run.messages.length} JSON line(s) and ${run.unparsedLines} ` +
              'other line(s) on stdout, expected the twin line and the unit line'
          );
          expectLeg(
            isObject(twin) && twin['event'] === 'twin',
            'simdevice\'s first line is not {"event":"twin",…}'
          );
          expectLeg(
            isObject(unitLine) && unitLine['event'] === 'unit',
            'simdevice\'s second line is not {"event":"unit",…}'
          );
          // The unit line names the unit the pusher read from the twin's
          // desired properties (the twin line carries only the cook fields).
          const printed = unitLine['temperatureUnit'];
          expectLeg(
            printed === target,
            `API → twin: the twin's desired temperatureUnit, as simdevice read it, is ` +
              `${shownUnit(printed)}, not ${target}: the PATCH did not write the unit to the twin`
          );
          const told = controller.told;
          expectLeg(
            told.length > 0,
            `pusher → controller: the controller was told nothing, though simdevice printed ` +
              `the unit line for ${target}`
          );
          const wrong = told.find(t => t.path !== COMMAND_PATH || t.temperatureUnit !== target);
          expectLeg(
            wrong === undefined,
            `pusher → controller: the controller was told ` +
              `${shownUnit(wrong?.temperatureUnit)} at ${wrong?.path === COMMAND_PATH ? 'set_temperature_unit' : 'another path'}, ` +
              `not ${target} at set_temperature_unit`
          );
          return `controller told ${target} ${told.length} time(s)`;
        } finally {
          await controller.close();
        }
      },
    },
    {
      name: "the simulated device's temperature unit is restored",
      // Runs whatever failed before it, so a failed run leaves the unit as found.
      always: true,
      async run(api: AcceptanceApi) {
        if (target === undefined || original === undefined) {
          // Nothing was changed.
          return;
        }
        await patchUnit(api, original);
        return original;
      },
    },
  ];
});
