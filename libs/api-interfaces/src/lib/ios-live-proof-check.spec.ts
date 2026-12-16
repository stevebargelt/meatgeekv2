/**
 * #907: a pull request that changes the live iOS proof runs it on its branch,
 * and the required `ios` check passes or fails with that run.
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ios-workflow-gate.spec.ts: api-interfaces runs in CI's lint-and-test matrix.
 * These tests read ios.yml and ios-live-proof.yml, run ios.yml's `changes`
 * step in a git repository shaped like GitHub's merge ref, run the `ios` gate
 * step, and run .github/scripts/ios-live-proof-dispatch.sh with a stub `gh`.
 *
 * Reads each workflow's staged copy while one exists (before
 * agent-install-workflows.yml moves it), else the installed one.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { liveProofHelpers } from './ios-live-proof-helpers.testing';
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const DISPATCH = path.join(REPO_ROOT, '.github/scripts/ios-live-proof-dispatch.sh');

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  'runs-on'?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  'run-name'?: string;
  on: {
    push?: { paths?: string[] };
    workflow_dispatch?: { inputs?: Record<string, { required?: boolean; default?: string }> };
  };
  jobs: Record<string, Job>;
}

const isWorkflow = (v: unknown): v is Workflow =>
  typeof v === 'object' && v !== null && 'on' in v && 'jobs' in v;
function load(name: string): Workflow {
  const loaded: unknown = yaml.load(readWorkflow(name));
  if (!isWorkflow(loaded)) throw new Error(`${name} has no on: or jobs:`);
  return loaded;
}

const ios = load('ios.yml');
const proof = load('ios-live-proof.yml');
const compact = (s: string | undefined) => (s ?? '').replace(/\s+/g, '');
const diffStep = ios.jobs['changes']?.steps?.find(s => s.id === 'diff');
const liveJob = ios.jobs['live-proof'];
const gateStep = ios.jobs['ios']?.steps?.[0];

function bash(script: string, env: Record<string, string>, cwd: string) {
  return spawnSync('bash', ['-c', script], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', ...env },
    encoding: 'utf8',
  });
}

describe('#907: the `live-proof` job', () => {
  it('runs only when `changes` says true, on a pull request from this repository', () => {
    expect(liveJob?.needs).toBe('changes');
    expect(compact(liveJob?.if)).toBe(
      "needs.changes.outputs.live_proof=='true'&&github.event_name=='pull_request'&&github.event.pull_request.head.repo.full_name==github.repository"
    );
    expect(compact(ios.jobs['changes']?.outputs?.['live_proof'])).toBe(
      '${{steps.diff.outputs.live_proof}}'
    );
  });

  it('dispatches with its own token, which may start a workflow and nothing more', () => {
    expect(liveJob?.permissions).toEqual({ contents: 'read', actions: 'write' });
    const step = liveJob?.steps?.find(s => s.id === 'proof');
    expect(step?.run).toBe('.github/scripts/ios-live-proof-dispatch.sh');
    expect(compact(step?.env?.['GH_TOKEN'])).toBe('${{github.token}}');
    expect(compact(step?.env?.['BRANCH'])).toBe('${{github.head_ref}}');
    expect(step?.env?.['REQUEST']).toMatch(/^pr-\$\{\{ github\.event\.pull_request\.number \}\}-/);
  });

  it('is in the `ios` gate’s needs', () => {
    expect(ios.jobs['ios']?.needs).toContain('live-proof');
  });

  it('watches the same paths ios-live-proof.yml’s push runs on', () => {
    const re = new RegExp(diffStep?.env?.['LIVE_PROOF_PATHS'] ?? '^$');
    const paths = proof.on.push?.paths ?? [];
    expect(paths.length).toBe(6);
    for (const p of paths) {
      expect([p, re.test(p.replace(/\*\*$/, 'X.swift'))]).toEqual([p, true]);
    }
  });

  // #936: the helper scripts the proof runs are part of it; other scripts are not.
  it('watches every helper script the proof runs, and no other script', () => {
    const re = new RegExp(diffStep?.env?.['LIVE_PROOF_PATHS'] ?? '^$');
    expect(liveProofHelpers()).toEqual(
      expect.arrayContaining([
        'apps/ios/scripts/api-warm.mjs',
        'apps/ios/scripts/sign-in-metrics.mjs',
      ])
    );
    for (const f of liveProofHelpers()) {
      expect([f, re.test(f)]).toEqual([f, true]);
    }
    for (const f of [
      'apps/ios/scripts/live-activity-push.mjs',
      'apps/ios/scripts/sentry-upload-dsyms.sh',
      'apps/ios/scripts/test/api-warm.test.mjs',
      'apps/ios/scripts/api-warm.mjs.bak',
    ]) {
      expect([f, re.test(f)]).toEqual([f, false]);
    }
  });
});

describe('#907: ios-live-proof.yml can be found by the run the check dispatched', () => {
  it('takes an optional request id', () => {
    const input = proof.on.workflow_dispatch?.inputs?.['request'];
    expect(input?.required).toBe(false);
    expect(input?.default).toBe('');
  });

  it('ends a requested run’s title with (<request>)', () => {
    expect(proof['run-name']).toContain(
      "inputs.request && format('iOS Live Proof {0} ({1})', inputs.ref, inputs.request)"
    );
  });
});

describe('#907: the `changes` step decides live_proof', () => {
  let repo: string;
  let out: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  const write = (f: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), f);
  };
  // GitHub's merge ref, with the base moved on: a file only the base changed
  // must not count.
  function mergeCommitTouching(prFile: string, baseFile: string) {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    write('README.md');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'pr');
    write(prFile);
    git('add', '-A');
    git('commit', '-q', '-m', 'pr');
    git('checkout', '-q', 'main');
    write(baseFile);
    git('add', '-A');
    git('commit', '-q', '-m', 'base moves on');
    git('merge', '-q', '--no-ff', '-m', 'merge pr into main', 'pr');
  }
  function decide(event: string, headRepo = 'owner/repo') {
    const r = bash(
      diffStep?.run ?? 'exit 99',
      {
        ...(diffStep?.env ?? {}),
        EVENT: event,
        HEAD_REPO: headRepo,
        REPO: 'owner/repo',
        GITHUB_OUTPUT: out,
      },
      repo
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return fs
      .readFileSync(out, 'utf8')
      .split('\n')
      .filter(l => l.startsWith('live_proof='))
      .join('\n');
  }

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-live-changes-'));
    out = path.join(repo, '..', `${path.basename(repo)}.out`);
    fs.writeFileSync(out, '');
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(out, { force: true });
  });

  it.each([
    'apps/ios/MeatGeekLiveUITests/LiveProofUITests.swift',
    'apps/ios/scripts/run-live-proof.sh',
    'apps/ios/scripts/sign-in-metrics.mjs',
    // #932: the warm-up run-live-proof.sh runs before the app launches.
    'apps/ios/scripts/api-warm.mjs',
    // #1015: the Device driver run-live-proof.sh drives simdevice through.
    'libs/live-proofs/src/device/steady.ts',
    'libs/live-proofs/bin/device-driver.cjs',
    '.github/workflows/ios-live-proof.yml',
  ])('says true when a pull request from this repository changes %s', f => {
    mergeCommitTouching(f, 'apps/web/src/x.ts');
    expect(decide('pull_request')).toBe('live_proof=true');
  });

  it.each([
    'apps/ios/MeatGeek/App.swift',
    'apps/ios/MeatGeekUITests/X.swift',
    'apps/ios/scripts/run-live-proof.sh.bak',
    'apps/ios/scripts/test/run-live-proof.test.mjs',
    'apps/ios/scripts/sentry-upload-dsyms.sh',
    // #936: the owner's hand tool, which the proof never runs.
    'apps/ios/scripts/live-activity-push.mjs',
    '.github/staged-workflows/ios-live-proof.yml',
    'apps/web-e2e/live/proof.spec.ts',
    'libs/live-proofsX/a.ts',
  ])('says false when the pull request changes only %s', f => {
    mergeCommitTouching(f, 'apps/ios/MeatGeekLiveUITests/OnlyOnMain.swift');
    expect(decide('pull_request')).toBe('live_proof=false');
  });

  it('says fork, never true, when a fork’s pull request changes the proof', () => {
    mergeCommitTouching('apps/ios/MeatGeekLiveUITests/X.swift', 'apps/web/src/x.ts');
    expect(decide('pull_request', 'someone/repo')).toBe('live_proof=fork');
    expect(decide('pull_request', '')).toContain('live_proof=fork');
  });

  it('says false on a push: ios-live-proof.yml’s own push trigger proves main', () => {
    expect(decide('push')).toBe('live_proof=false');
  });
});

describe('#907: the `ios` gate and the live proof', () => {
  type Need = { result: string; outputs?: Record<string, string> };
  const run = (n: Record<string, Need>) =>
    bash(gateStep?.run ?? 'exit 99', { NEEDS: JSON.stringify(n) }, REPO_ROOT);
  const changes = (iosOut: string, live: string): Need => ({
    result: 'success',
    outputs: { ios: iosOut, live_proof: live },
  });
  const ok = { result: 'success' };
  const skipped = { result: 'skipped' };
  // #916: build passes the UI-test decision on; false keeps ui-tests out.
  const built = { result: 'success', outputs: { run_ui_tests: 'false' } };

  it('passes when the proof ran on the branch and passed', () => {
    const r = run({
      changes: changes('true', 'true'),
      'ios-scripts': ok,
      build: built,
      'unit-tests': ok,
      'live-proof': ok,
    });
    expect(r.status).toBe(0);
  });

  it.each(['failure', 'cancelled', 'skipped'])('fails when the proof was %s', result => {
    const r = run({
      changes: changes('true', 'true'),
      'ios-scripts': ok,
      build: built,
      'unit-tests': ok,
      'live-proof': { result },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`live-proof (${result})`);
  });

  // A passing proof never stands in for the iOS build: both are required when
  // both kinds of path changed.
  it.each(['ios-scripts', 'build', 'unit-tests'])(
    'fails when the proof passed but %s did not',
    job => {
      const r = run({
        changes: changes('true', 'true'),
        'ios-scripts': ok,
        build: built,
        'unit-tests': ok,
        'live-proof': ok,
        [job]: { result: 'failure' },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(`${job} (failure)`);
      expect(r.stdout).not.toContain('live-proof (');
    }
  );

  it('fails a fork’s pull request that changes the proof, saying why', () => {
    const r = run({
      changes: changes('true', 'fork'),
      'ios-scripts': ok,
      build: built,
      'unit-tests': ok,
      'live-proof': skipped,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('fork');
  });

  it('passes without the proof when no proof path changed', () => {
    const r = run({
      changes: changes('true', 'false'),
      'ios-scripts': ok,
      build: built,
      'unit-tests': ok,
      'live-proof': skipped,
    });
    expect(r.status).toBe(0);
    const none = run({
      changes: changes('false', 'false'),
      'ios-scripts': skipped,
      build: skipped,
      'unit-tests': skipped,
      'live-proof': skipped,
    });
    expect(none.status).toBe(0);
    expect(none.stdout).toContain('No iOS path changed');
  });

  it('needs only the proof when only ios-live-proof.yml changed', () => {
    const r = run({
      changes: changes('false', 'true'),
      'ios-scripts': skipped,
      build: skipped,
      'unit-tests': skipped,
      'live-proof': { result: 'failure' },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('live-proof (failure)');
  });

  it('fails on a live_proof value it does not know', () => {
    const r = run({
      changes: changes('false', 'maybe'),
      'ios-scripts': skipped,
      build: skipped,
      'unit-tests': skipped,
      'live-proof': skipped,
    });
    expect(r.status).toBe(1);
  });
});

/**
 * A stub `gh` for ios-live-proof-dispatch.sh. It logs each call to
 * $STUB_DIR/gh.log and answers from the files dispatch() writes there. The
 * queue and jobs reads answer with GitHub-shaped JSON put through the script's
 * own --jq filter, so the filters are tested too. No bash \${...} in it: the
 * template literal would read it as its own.
 */
const GH_STUB = String.raw`#!/bin/bash
log="$STUB_DIR/gh.log"
printf '%s\n' "$*" >> "$log"
# Prints line n of a file, its last line once n passes the end.
nth() { total=$(wc -l < "$2"); n=$1; [ "$n" -le "$total" ] || n=$total; sed -n "$n"p "$2"; }
runs=repos/owner/repo/actions/workflows/ios-live-proof.yml/runs
case "$1 $2" in
  "workflow run") [ "$STUB_DISPATCH_FAILS" = 0 ] || { echo "HTTP 403" >&2; exit 1; } ;;
  "api $runs?per_page=50")
    k=$(grep -c '/runs?per_page' "$log")
    [ -f "$STUB_DIR/pending-$k.json" ] || k=$(ls "$STUB_DIR"/pending-*.json | wc -l)
    jq -r "$4" "$STUB_DIR/pending-$k.json" ;;
  "api $runs?event=workflow_dispatch&per_page=50")
    # The d-th dispatch's run, 4241 + d, appears after STUB_FOUND empty reads.
    d=$(grep -c '^workflow run' "$log")
    n=$(awk -v d="$d" '/^workflow run/ { w++ } w == d && /runs\?event/ { c++ } END { print c + 0 }' "$log")
    if [ "$STUB_FOUND" -ge 0 ] && [ "$n" -gt "$STUB_FOUND" ]; then echo "$((4241 + d))"; fi ;;
  "api repos/owner/repo/actions/runs/"*/jobs)
    f="$STUB_DIR/jobs-$(echo "$2" | cut -d/ -f6).json"
    [ -f "$f" ] || { echo "HTTP 502" >&2; exit 1; }
    jq -r "$4" "$f" ;;
  "api repos/owner/repo/actions/runs/"*)
    id=$(echo "$2" | cut -d/ -f6)
    nth "$(grep -c "^api repos/owner/repo/actions/runs/$id --jq" "$log")" "$STUB_DIR/states-$id" ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
`;

describe('#907: ios-live-proof-dispatch.sh', () => {
  let dir: string;
  let ghLog: string;
  let output: string;
  let summary: string;

  type JobFixture = { name: string; status: string; steps: { name: string }[] };
  const step = [{ name: 'Set up job' }];
  // Both jobs ran: resolve, then ios-acceptance started its steps.
  const bothRan: JobFixture[] = [
    { name: 'resolve', status: 'completed', steps: step },
    { name: 'ios-acceptance', status: 'completed', steps: step },
  ];

  /**
   * Runs the script with a stub gh. `found` is how many run-list reads come
   * back empty before the run appears (-1: never); `states` are the run reads
   * in order, the last repeated. The n-th dispatch (request pr-12-345-1, then
   * pr-12-345-1-2, ...) makes run 4241 + n; `runs[n-1]` overrides its states and
   * its jobs list (default `bothRan`; 'unreadable': the read fails). `pending`
   * are the reads of how many proof runs wait in the queue, in order, the last
   * repeated (default 0); each read also lists a running, a queued and a
   * finished run, which must not count.
   */
  function dispatch(opts: {
    found?: number;
    states?: string[];
    runs?: { states: string[]; jobs?: JobFixture[] | 'unreadable' }[];
    pending?: string[];
    request?: string;
    dispatchFails?: boolean;
  }) {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const runs = opts.runs ?? [{ states: opts.states ?? ['completed success'] }];
    runs.forEach((run, n) => {
      fs.writeFileSync(path.join(dir, `states-${4242 + n}`), run.states.join('\n') + '\n');
      if (run.jobs !== 'unreadable') {
        const jobs = run.jobs ?? bothRan;
        fs.writeFileSync(
          path.join(dir, `jobs-${4242 + n}.json`),
          JSON.stringify({ total_count: jobs.length, jobs })
        );
      }
    });
    (opts.pending ?? ['0']).forEach((count, k) => {
      const others = ['in_progress', 'queued', 'completed'].map(status => ({ status }));
      const waiting = Array.from({ length: Number(count) }, () => ({ status: 'pending' }));
      fs.writeFileSync(
        path.join(dir, `pending-${k + 1}.json`),
        JSON.stringify({ workflow_runs: [...others, ...waiting] })
      );
    });
    fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
    const r = spawnSync('bash', [DISPATCH], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        REPO: 'owner/repo',
        BRANCH: 'agent/issue-907-x',
        REQUEST: opts.request ?? 'pr-12-345-1',
        GH_TOKEN: 'not-a-token',
        POLL_SECONDS: '0',
        SLOT_POLLS: '4',
        FIND_TRIES: '3',
        MAX_POLLS: '5',
        MAX_DISPATCHES: '3',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SERVER_URL: 'https://github.example',
        STUB_DIR: dir,
        STUB_FOUND: String(opts.found ?? 0),
        STUB_DISPATCH_FAILS: opts.dispatchFails ? '1' : '0',
      },
      encoding: 'utf8',
    });
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n') : [];
    return {
      status: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      ghCalls,
      dispatches: ghCalls.filter(c => c.startsWith('workflow run')),
      output: fs.readFileSync(output, 'utf8'),
      summary: fs.readFileSync(summary, 'utf8'),
    };
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-live-dispatch-'));
    ghLog = path.join(dir, 'gh.log');
    output = path.join(dir, 'output');
    summary = path.join(dir, 'summary');
    fs.writeFileSync(output, '');
    fs.writeFileSync(summary, '');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('dispatches from main naming the branch and request, waits, and passes with the run', () => {
    const r = dispatch({ found: 1, states: ['queued ', 'in_progress ', 'completed success'] });
    expect(r.status).toBe(0);
    expect(r.dispatches).toEqual([
      'workflow run ios-live-proof.yml --repo owner/repo --ref main -f ref=agent/issue-907-x -f request=pr-12-345-1',
    ]);
    expect(r.ghCalls.filter(c => c.includes('actions/runs/4242'))).toHaveLength(3);
    expect(r.output).toContain('run_id=4242');
    expect(r.output).toContain('run_url=https://github.example/owner/repo/actions/runs/4242');
    expect(r.summary).toContain('https://github.example/owner/repo/actions/runs/4242');
    expect(r.summary).toContain('`success`');
  });

  it('finds the run by the title ending in (<request>)', () => {
    const r = dispatch({});
    const list = r.ghCalls.find(c => c.includes('/runs?event=workflow_dispatch'));
    expect(list).toContain('endswith("(pr-12-345-1)")');
  });

  it.each(['failure', 'cancelled', 'timed_out'])('fails, linking the run, when it ended %s', c => {
    const r = dispatch({ states: [`completed ${c}`] });
    expect(r.status).toBe(1);
    expect(r.summary).toContain('actions/runs/4242');
    expect(r.summary).toContain(`\`${c}\``);
  });

  it('fails when the dispatched run never appears', () => {
    const r = dispatch({ found: -1 });
    expect(r.status).toBe(1);
    expect(r.output).toBe('');
    expect(r.summary).toContain('pr-12-345-1');
  });

  it('fails when the run has not finished by its last read', () => {
    const r = dispatch({ states: ['in_progress '] });
    expect(r.status).toBe(1);
    expect(r.summary).toContain('gave up waiting');
  });

  it('fails when GitHub refuses the dispatch', () => {
    const r = dispatch({ dispatchFails: true });
    expect(r.status).not.toBe(0);
    expect(r.ghCalls[r.ghCalls.length - 1]).toMatch(/^workflow run /);
  });

  describe('#934: a run cancelled while it waited is not a result', () => {
    // Replaced while pending in the workflow's group: GitHub lists no jobs.
    const replaced = { states: ['pending ', 'completed cancelled'], jobs: [] };

    it('dispatches again under a new request when the run ended cancelled with no job started', () => {
      const r = dispatch({ runs: [replaced, { states: ['queued ', 'completed success'] }] });
      expect(r.status).toBe(0);
      expect(r.dispatches).toEqual([
        'workflow run ios-live-proof.yml --repo owner/repo --ref main -f ref=agent/issue-907-x -f request=pr-12-345-1',
        'workflow run ios-live-proof.yml --repo owner/repo --ref main -f ref=agent/issue-907-x -f request=pr-12-345-1-2',
      ]);
      expect(r.ghCalls).toContain(
        'api repos/owner/repo/actions/workflows/ios-live-proof.yml/runs?event=workflow_dispatch&per_page=50 --jq .workflow_runs[] | select(.display_title | endswith("(pr-12-345-1-2)")) | .id'
      );
      expect(r.output.trim().split('\n').pop()).toBe(
        'run_url=https://github.example/owner/repo/actions/runs/4243'
      );
      expect(r.summary).toContain('actions/runs/4242');
      expect(r.summary).toContain('dispatched again');
      expect(r.summary).toContain('actions/runs/4243');
      expect(r.summary).toContain('`success`');
    });

    it('reports a real fail from the run it dispatched again', () => {
      const r = dispatch({ runs: [replaced, { states: ['completed failure'] }] });
      expect(r.status).toBe(1);
      expect(r.dispatches).toHaveLength(2);
      expect(r.stdout).toContain(
        '(completed failure): https://github.example/owner/repo/actions/runs/4243'
      );
    });

    it('dispatches again when ios-acceptance was replaced while it waited for the acceptance user', () => {
      const waited: JobFixture[] = [
        { name: 'resolve', status: 'completed', steps: step },
        { name: 'ios-acceptance', status: 'completed', steps: [] },
      ];
      const r = dispatch({
        runs: [
          { states: ['completed cancelled'], jobs: waited },
          { states: ['completed success'] },
        ],
      });
      expect(r.status).toBe(0);
      expect(r.dispatches).toHaveLength(2);
    });

    it('fails a cancel after ios-acceptance started without dispatching again', () => {
      const r = dispatch({
        runs: [
          { states: ['completed cancelled'], jobs: bothRan },
          { states: ['completed success'] },
        ],
      });
      expect(r.status).toBe(1);
      expect(r.dispatches).toHaveLength(1);
    });

    it('fails without dispatching again when it cannot read the jobs', () => {
      const r = dispatch({ runs: [{ states: ['completed cancelled'], jobs: 'unreadable' }] });
      expect(r.status).toBe(1);
      expect(r.dispatches).toHaveLength(1);
    });

    it('stops after MAX_DISPATCHES runs all replaced while waiting, and says so', () => {
      const r = dispatch({
        runs: [replaced, replaced, replaced, { states: ['completed success'] }],
      });
      expect(r.status).toBe(1);
      expect(r.dispatches).toHaveLength(3);
      expect(r.summary).toContain('3 times');
    });

    it('waits until no other proof is pending before it dispatches, so it never replaces one', () => {
      const r = dispatch({ pending: ['1', '1', '0'] });
      expect(r.status).toBe(0);
      const firstDispatch = r.ghCalls.findIndex(c => c.startsWith('workflow run'));
      const slotReads = r.ghCalls.slice(0, firstDispatch);
      expect(slotReads).toHaveLength(3);
      expect(slotReads.every(c => c.includes('/runs?per_page=50'))).toBe(true);
      expect(slotReads[0]).toContain('.status == "pending"');
    });

    it('waits for a free slot again before dispatching again', () => {
      const r = dispatch({
        pending: ['0', '1', '0'],
        runs: [replaced, { states: ['completed success'] }],
      });
      expect(r.status).toBe(0);
      const second = r.ghCalls.lastIndexOf(r.dispatches[1]);
      const slotReads = r.ghCalls.slice(0, second).filter(c => c.includes('/runs?per_page=50'));
      expect(slotReads).toHaveLength(3);
    });

    it('dispatches anyway when the queue stays full for SLOT_POLLS reads', () => {
      const r = dispatch({ pending: ['1'] });
      expect(r.status).toBe(0);
      expect(r.ghCalls.filter(c => c.includes('/runs?per_page=50'))).toHaveLength(4);
      expect(r.dispatches).toHaveLength(1);
      expect(r.stdout).toContain('dispatching anyway');
    });
  });

  it('refuses a request id that is not one, before dispatching', () => {
    const r = dispatch({ request: 'x"); .[0] #' });
    expect(r.status).toBe(2);
    expect(r.ghCalls).toEqual([]);
  });
});
