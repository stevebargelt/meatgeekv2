/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { once } from 'events';
import { chmodSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { ProofGroup } from './lib/proof';
import { makeRedactor } from './lib/runner';
import { CHART } from './proofs/volume-cook-chart.proof';
import {
  CHART_DEVICE,
  PEER_TOKEN,
  SIM_DEVICE,
  STANDING_CHART_COOK_ID,
  TOKEN,
  chartEnv,
  drainEvents,
  fakeClock,
  fakeDir,
  currentStub,
  installStubHarness,
  run,
  setStub,
  simEnv,
  startStub,
} from './lib/stub-harness.testing';

installStubHarness();

describe('DPS mode (HAR-138)', () => {
  const ID_SCOPE = '0ne00SCOPE-VALUE';
  const ENDPOINT = 'dps-endpoint.example.test';
  const SIM_STATE_DIR = '/state/SIM-STATE-DIR-VALUE';
  const CHART_STATE_DIR = '/state/CHART-STATE-DIR-VALUE';
  /** A claim code, as simdevice prints it. */
  const CLAIM_CODE = '7K3M-9QXR-2HTV';

  const childProcess = jest.requireActual<typeof import('child_process')>('child_process');
  let spawnSpy: jest.SpyInstance;
  beforeEach(() => {
    spawnSpy = jest.spyOn(childProcess, 'spawn');
  });
  afterEach(() => {
    spawnSpy.mockRestore();
  });
  /** The env of each `spawn` call, in order. */
  const spawnedEnvs = (): NodeJS.ProcessEnv[] =>
    spawnSpy.mock.calls.map(call => (call[2] as { env: NodeJS.ProcessEnv }).env);

  const baseEnv = () => ({
    ACCEPTANCE_BASE_URL: currentStub().baseUrl,
    ACCEPTANCE_BEARER_TOKEN: TOKEN,
    ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
    ACCEPTANCE_SIM_DEVICE_ID: SIM_DEVICE,
  });

  /** A script that prints `stdout`, writes `stderr` and exits `code`. */
  function script(name: string, body: string): string {
    const path = join(fakeDir, name);
    writeFileSync(path, `#!${process.execPath}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }
  const quietBin = () => script('simdevice-quiet', "process.stdout.write('{}\\n');");

  /** A one-proof group sending once as the simulated device, then as the chart device. */
  const sendAsBoth: ProofGroup = {
    name: 'dps',
    create: () => [
      {
        name: 'sends as each device',
        run: async api => {
          await api.runSimDevice(['--count', '1']);
          if (api.chartDeviceId !== undefined) {
            await api.runSimDevice(['--count', '1'], { device: 'chart' });
          }
        },
      },
    ],
  };

  const pick = (env: NodeJS.ProcessEnv, names: readonly string[]) =>
    Object.fromEntries(names.filter(n => env[n] !== undefined).map(n => [n, env[n]]));
  const DEVICE_VARIABLES = [
    'MEATGEEK_DPS_ID_SCOPE',
    'MEATGEEK_DPS_ENDPOINT',
    'MEATGEEK_DEVICE_ID',
    'MEATGEEK_STATE_DIR',
    'ACCEPTANCE_BEARER_TOKEN',
    'ACCEPTANCE_PEER_BEARER_TOKEN',
  ];

  describe('the env handed to spawn', () => {
    it('(a) the four MEATGEEK_* variables for each device, and no SIMDEVICE_* variable', async () => {
      setStub(await startStub());
      // A SIMDEVICE_* or MEATGEEK_* variable in the runner's own environment
      // is never handed on.
      process.env['SIMDEVICE_STRAY'] = 'stray';
      process.env['MEATGEEK_DEVICE_ID'] = 'stray-device';
      try {
        const result = await run(
          {
            ...baseEnv(),
            ACCEPTANCE_SIMDEVICE_BIN: quietBin(),
            ACCEPTANCE_DPS_ID_SCOPE: ID_SCOPE,
            ACCEPTANCE_DPS_ENDPOINT: ` ${ENDPOINT} `,
            ACCEPTANCE_SIM_STATE_DIR: SIM_STATE_DIR,
            ACCEPTANCE_CHART_DEVICE_ID: CHART_DEVICE,
            ACCEPTANCE_CHART_STATE_DIR: CHART_STATE_DIR,
          },
          [sendAsBoth]
        );
        expect(result.failures).toEqual([]);
      } finally {
        delete process.env['SIMDEVICE_STRAY'];
        delete process.env['MEATGEEK_DEVICE_ID'];
      }

      const [sim, chart] = spawnedEnvs();
      expect(spawnSpy).toHaveBeenCalledTimes(2);
      for (const env of [sim, chart]) {
        expect(Object.keys(env).filter(name => name.startsWith('SIMDEVICE_'))).toEqual([]);
      }
      expect(pick(sim, DEVICE_VARIABLES)).toEqual({
        MEATGEEK_DPS_ID_SCOPE: ID_SCOPE,
        MEATGEEK_DPS_ENDPOINT: ENDPOINT,
        MEATGEEK_DEVICE_ID: SIM_DEVICE,
        MEATGEEK_STATE_DIR: SIM_STATE_DIR,
      });
      expect(pick(chart, DEVICE_VARIABLES)).toEqual({
        MEATGEEK_DPS_ID_SCOPE: ID_SCOPE,
        MEATGEEK_DPS_ENDPOINT: ENDPOINT,
        MEATGEEK_DEVICE_ID: CHART_DEVICE,
        MEATGEEK_STATE_DIR: CHART_STATE_DIR,
      });
    });

    it('(b) without ACCEPTANCE_DPS_ENDPOINT: three MEATGEEK_* variables', async () => {
      setStub(await startStub());
      const result = await run(
        {
          ...baseEnv(),
          ACCEPTANCE_SIMDEVICE_BIN: quietBin(),
          ACCEPTANCE_DPS_ID_SCOPE: ID_SCOPE,
          ACCEPTANCE_SIM_STATE_DIR: SIM_STATE_DIR,
        },
        [sendAsBoth]
      );
      expect(result.failures).toEqual([]);

      expect(spawnedEnvs().map(env => pick(env, DEVICE_VARIABLES))).toEqual([
        {
          MEATGEEK_DPS_ID_SCOPE: ID_SCOPE,
          MEATGEEK_DEVICE_ID: SIM_DEVICE,
          MEATGEEK_STATE_DIR: SIM_STATE_DIR,
        },
      ]);
    });

    it("(c) the runner's own env minus the tokens, plus the device's DPS variables", async () => {
      setStub(await startStub());
      const bin = quietBin();
      const sim = simEnv();
      const chart = chartEnv();
      const result = await run({ ...baseEnv(), ...sim, ACCEPTANCE_SIMDEVICE_BIN: bin, ...chart }, [
        sendAsBoth,
      ]);
      expect(result.failures).toEqual([]);

      const expected = (deviceId: string, stateDir: string) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          MEATGEEK_DPS_ID_SCOPE: sim['ACCEPTANCE_DPS_ID_SCOPE'],
          MEATGEEK_DEVICE_ID: deviceId,
          MEATGEEK_STATE_DIR: stateDir,
        };
        delete env['ACCEPTANCE_BEARER_TOKEN'];
        delete env['ACCEPTANCE_PEER_BEARER_TOKEN'];
        return env;
      };
      expect(spawnedEnvs()).toEqual([
        expected(SIM_DEVICE, sim['ACCEPTANCE_SIM_STATE_DIR']),
        expected(CHART_DEVICE, chart['ACCEPTANCE_CHART_STATE_DIR']),
      ]);
      expect(spawnSpy.mock.calls.map(call => call[0])).toEqual([bin, bin]);
    });
  });

  describe('configuration errors stop the run before any proof, naming variables, never values', () => {
    const VALUES = [ID_SCOPE, SIM_STATE_DIR, CHART_STATE_DIR];
    /** The simulated device, complete. */
    const simInputs = () => ({
      ACCEPTANCE_SIMDEVICE_BIN: quietBin(),
      ACCEPTANCE_DPS_ID_SCOPE: ID_SCOPE,
      ACCEPTANCE_SIM_STATE_DIR: SIM_STATE_DIR,
    });

    // The inputs are thunks: quietBin() writes a script, which needs the temp
    // dir beforeAll makes.
    it.each<[string, () => Record<string, string | undefined>, string]>([
      [
        'there is no ID scope',
        () => ({ ...simInputs(), ACCEPTANCE_DPS_ID_SCOPE: undefined }),
        'acceptance: ACCEPTANCE_DPS_ID_SCOPE is not set; the live acceptance run needs it',
      ],
      [
        'the simulated device has no state dir',
        () => ({ ...simInputs(), ACCEPTANCE_SIM_STATE_DIR: undefined }),
        'acceptance: ACCEPTANCE_SIM_STATE_DIR is not set; the live acceptance run needs it',
      ],
      [
        'the chart device has a state dir but no id',
        () => ({ ...simInputs(), ACCEPTANCE_CHART_STATE_DIR: CHART_STATE_DIR }),
        'acceptance: ACCEPTANCE_CHART_STATE_DIR is set but ACCEPTANCE_CHART_DEVICE_ID is not; the ' +
          'chart device needs both or neither',
      ],
      [
        'the chart device has an id but no state dir',
        () => ({ ...simInputs(), ACCEPTANCE_CHART_DEVICE_ID: CHART_DEVICE }),
        'acceptance: ACCEPTANCE_CHART_DEVICE_ID is set but ACCEPTANCE_CHART_STATE_DIR is not; the ' +
          'chart device needs both or neither',
      ],
    ])('(e) %s', async (_what, given, message) => {
      setStub(await startStub());
      const result = await run({ ...baseEnv(), ...given() });

      expect(result.exitCode).toBe(2);
      expect(result.failures).toEqual([message]);
      for (const text of [result.output, ...result.failures]) {
        for (const value of VALUES) expect(text).not.toContain(value);
      }
      expect(currentStub().requests).toHaveLength(0);
      expect(spawnSpy).not.toHaveBeenCalled();
    });
  });

  describe('the claim code never reaches the output', () => {
    it('the redactor masks a claim code, but not a UUID or other dashed ids', () => {
      const redact = makeRedactor([]);
      expect(redact(`code ${CLAIM_CODE}, again (${CLAIM_CODE.toLowerCase()})`)).toBe(
        `code [redacted], again (${CLAIM_CODE.toLowerCase()})`
      );
      for (const text of [
        STANDING_CHART_COOK_ID,
        STANDING_CHART_COOK_ID.toUpperCase(),
        'meatgeek-dev-simulated-smoker-chart',
        '20261119170000-abc123',
      ]) {
        expect(redact(text)).toBe(text);
      }
    });

    it('a claim code simdevice prints on stdout or stderr is masked in the failure and the output', async () => {
      setStub(await startStub());
      const bin = script(
        'simdevice-claim-leak',
        `process.stderr.write('minted claim code ${CLAIM_CODE}\\n');
process.stdout.write(JSON.stringify({ event: 'twin', claimCode: '${CLAIM_CODE}' }) + '\\n');
process.exitCode = 1;`
      );
      const result = await run(
        {
          ...baseEnv(),
          ACCEPTANCE_SIMDEVICE_BIN: bin,
          ACCEPTANCE_DPS_ID_SCOPE: ID_SCOPE,
          ACCEPTANCE_SIM_STATE_DIR: SIM_STATE_DIR,
        },
        [
          {
            name: 'claim leak',
            create: () => [
              {
                name: 'echoes what simdevice printed',
                run: async api => {
                  const sent = await api.runSimDevice(['--twin', '--count', '0']);
                  throw new Error(
                    `simdevice said ${sent.stderrFirstLine} and ${JSON.stringify(sent.messages)}`
                  );
                },
              },
            ],
          },
        ]
      );

      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain('simdevice → exit 1');
      expect(result.failures[0]).toContain('minted claim code [redacted]');
      expect(result.failures[0]).toContain('"claimCode":"[redacted]"');
      for (const text of [result.output, ...result.failures]) {
        expect(text).not.toContain(CLAIM_CODE);
        expect(text).not.toContain(SIM_STATE_DIR);
      }
    });
  });
});
