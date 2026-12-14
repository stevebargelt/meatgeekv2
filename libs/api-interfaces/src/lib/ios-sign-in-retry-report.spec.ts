/**
 * #914: a live iOS proof run that needed the sign-in retry is reported, a pass
 * on the retry included, and more than one such run in 7 days says so.
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ios-live-proof-triggers.spec.ts: api-interfaces runs in CI's lint-and-test
 * matrix. These tests run ios-live-proof.yml's proof step with a stand-in
 * runner script, read the `retry-report` job's wiring, and run
 * .github/scripts/ios-sign-in-retry-report.sh with a stub `gh`.
 *
 * Reads .github/staged-workflows/ios-live-proof.yml while one exists, else the
 * installed one (workflow-file.testing.ts).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');
const REPORT = path.join(REPO_ROOT, '.github/scripts/ios-sign-in-retry-report.sh');

interface Step {
  id?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  'continue-on-error'?: boolean;
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}
const isWorkflow = (v: unknown): v is Workflow =>
  typeof v === 'object' && v !== null && 'jobs' in v;
const loaded: unknown = yaml.load(readWorkflow('ios-live-proof.yml'));
if (!isWorkflow(loaded)) throw new Error('ios-live-proof.yml has no jobs:');
const wf = loaded;

const TITLE = "ios-live-proof: runs that needed the sign-in retry (Microsoft's side)";
const MARKER = '<!-- ios-sign-in-retry -->';
// 2026-12-14T00:00:00Z
const NOW = Date.UTC(2026, 11, 14) / 1000;
const DAY = 86400;
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.000Z$/, 'Z');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-retry-report-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('#914: the proof step says whether the run needed the sign-in retry', () => {
  const proofStep = wf.jobs['ios-acceptance']?.steps?.find(s => s.id === 'proof');

  /** Runs the proof step with a stand-in runner script that prints `log` and exits `rc`. */
  function runProofStep(log: string, rc: number) {
    const script = proofStep?.run;
    if (script === undefined) throw new Error('ios-acceptance has no step with id: proof');
    const runner = path.join(dir, 'apps/ios/scripts/run-live-proof.sh');
    fs.mkdirSync(path.dirname(runner), { recursive: true });
    fs.writeFileSync(path.join(dir, 'log.txt'), log);
    fs.writeFileSync(runner, `#!/bin/bash\ncat "${dir}/log.txt"\nexit ${rc}\n`, { mode: 0o755 });
    const temp = path.join(dir, 'temp');
    fs.mkdirSync(temp, { recursive: true });
    const output = path.join(dir, 'output');
    fs.writeFileSync(output, '');
    const r = spawnSync('bash', ['-c', script], {
      cwd: dir,
      env: {
        PATH: process.env['PATH'] ?? '',
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_WORKSPACE: dir,
        GITHUB_RUN_ID: '1',
        ACCEPTANCE_IOS_DEVICE_ID: 'sim-ios',
      },
      encoding: 'utf8',
    });
    const outputs = fs
      .readFileSync(output, 'utf8')
      .split('\n')
      .filter(l => l.startsWith('sign_in_retries='));
    return { status: r.status, outputs };
  }

  it('is 1 when the runner printed METRIC ios-sign-in-retries 1, on a pass or a fail', () => {
    const lines =
      'FAIL 1. sign in: Microsoft’s UPN page: none of …\nPASS 1. sign in\nMETRIC ios-sign-in-retries 1\n';
    expect(runProofStep(lines, 0)).toEqual({ status: 0, outputs: ['sign_in_retries=1'] });
    expect(runProofStep(lines, 65)).toEqual({ status: 65, outputs: ['sign_in_retries=1'] });
  });

  it('is 0 when the runner printed 0, or stopped before its METRIC line', () => {
    expect(runProofStep('PASS 1. sign in\nMETRIC ios-sign-in-retries 0\n', 0)).toEqual({
      status: 0,
      outputs: ['sign_in_retries=0'],
    });
    expect(runProofStep('run-live-proof: missing: ACCEPTANCE_USER_UPN\n', 2)).toEqual({
      status: 2,
      outputs: ['sign_in_retries=0'],
    });
  });

  it('is the job’s output', () => {
    expect(wf.jobs['ios-acceptance']?.outputs?.['sign_in_retries']).toBe(
      '${{ steps.proof.outputs.sign_in_retries }}'
    );
  });
});

describe('#914: the retry-report job', () => {
  const job = wf.jobs['retry-report'];
  const step = job?.steps?.find(s => s.run !== undefined);

  it('runs for every run that needed the retry, whatever started it and however it ended', () => {
    expect(job?.needs).toEqual(['resolve', 'ios-acceptance']);
    expect(job?.if).toBe("always() && needs.ios-acceptance.outputs.sign_in_retries == '1'");
    expect(job?.if).not.toContain('event_name');
    expect(job?.permissions).toEqual({ contents: 'read', issues: 'write' });
  });

  it('never fails the run: ios.yml’s live-proof reads the run’s conclusion', () => {
    expect(job?.['continue-on-error']).toBe(true);
    const dispatch = fs.readFileSync(
      path.join(REPO_ROOT, '.github/scripts/ios-live-proof-dispatch.sh'),
      'utf8'
    );
    expect(dispatch).toContain('[ "$conclusion" = success ]');
  });

  it('runs the report script with the run, its branch, commit, event and result', () => {
    expect(step?.run).toBe('.github/scripts/ios-sign-in-retry-report.sh');
    expect(step?.env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      REPO: '${{ github.repository }}',
      RUN_URL:
        '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
      SHA: '${{ needs.resolve.outputs.sha }}',
      BRANCH: '${{ needs.resolve.outputs.branch }}',
      EVENT: '${{ github.event_name }}',
      OUTCOME: '${{ needs.ios-acceptance.result }}',
    });
    const checkout = job?.steps?.find(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(fs.statSync(REPORT).mode & 0o111).not.toBe(0);
  });
});

/**
 * A stub gh: logs each call's first words to gh.log, writes a comment's body
 * to body.txt, answers `issue list` from issues.json and the comments read
 * from comments.json (one JSON array per page) through the script's own --jq.
 */
const GH_STUB = String.raw`#!/bin/bash
printf '%s %s %s\n' "$1" "$2" "$3" >> "$STUB_DIR/gh.log"
case "$1 $2" in
  "issue list") cat "$STUB_DIR/issues.json" ;;
  "issue create") echo "https://github.com/owner/repo/issues/77" ;;
  "issue comment")
    while [ $# -gt 0 ]; do
      if [ "$1" = "--body" ]; then printf '%s' "$2" > "$STUB_DIR/body.txt"; fi
      shift
    done ;;
  "issue edit") printf 'edit %s\n' "$*" >> "$STUB_DIR/gh.log" ;;
  "api --paginate")
    [ "$STUB_API_FAILS" = 0 ] || { echo "HTTP 502" >&2; exit 1; }
    jq -r "$5" "$STUB_DIR/comments.json" ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
`;

describe('#914: ios-sign-in-retry-report.sh', () => {
  type Comment = { created_at: string; body: string };

  function report(opts: {
    issue?: number;
    pages?: Comment[][];
    outcome?: string;
    apiFails?: boolean;
  }) {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
    const issues =
      opts.issue === undefined
        ? [{ number: 5, title: `${TITLE} (old)` }]
        : [{ number: opts.issue, title: TITLE }];
    fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify(issues));
    fs.writeFileSync(
      path.join(dir, 'comments.json'),
      (opts.pages ?? [[]]).map(p => JSON.stringify(p)).join('\n')
    );
    const r = spawnSync('bash', [REPORT], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        STUB_DIR: dir,
        STUB_API_FAILS: opts.apiFails ? '1' : '0',
        REPO: 'owner/repo',
        RUN_URL: 'https://github.com/owner/repo/actions/runs/4242',
        SHA: 'c'.repeat(40),
        BRANCH: 'main',
        EVENT: 'schedule',
        OUTCOME: opts.outcome ?? 'success',
        GH_TOKEN: 'not-a-token',
        NOW: String(NOW),
      },
      encoding: 'utf8',
    });
    const read = (f: string) =>
      fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '';
    return {
      status: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      body: read('body.txt'),
      calls: read('gh.log').trim().split('\n'),
    };
  }

  const retried = (daysAgo: number): Comment => ({
    created_at: iso(NOW - daysAgo * DAY),
    body: `${MARKER}\nRun … needed the sign-in retry`,
  });

  it('opens the issue when none with its exact title is open, and counts this run as the first', () => {
    const r = report({});
    expect(r.status).toBe(0);
    expect(r.calls).toEqual(['issue list --repo', 'issue create --repo', 'issue comment 77']);
    expect(r.body.startsWith(`${MARKER}\n`)).toBe(true);
    expect(r.body).toContain(
      'Run https://github.com/owner/repo/actions/runs/4242 (`schedule`, branch `main`, commit `ccccccc`) needed the sign-in retry'
    );
    expect(r.body).toContain('and the run passed on the retry.');
    expect(r.body).toContain(
      'Runs that needed the retry in the 7 days to 2026-12-14T00:00:00Z: **1**.'
    );
    expect(r.body).not.toContain('More than one');
  });

  it('counts the runs of the last 7 days from its own earlier comments, this one included', () => {
    const r = report({
      issue: 31,
      pages: [
        [
          retried(8),
          // Older than 7 days, edited since: the API returns it, and it does not count.
          { created_at: iso(NOW - 7 * DAY - 1), body: `${MARKER}\nedited` },
          { created_at: iso(NOW - DAY), body: 'A person’s comment' },
        ],
        [retried(3)],
      ],
    });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      'issue list --repo',
      `api --paginate repos/owner/repo/issues/31/comments?since=${iso(NOW - 7 * DAY)}&per_page=100`,
      'issue comment 31',
      'issue edit 31',
      'edit issue edit 31 --repo owner/repo --add-label needs-triage',
    ]);
    expect(r.body).toContain('in the 7 days to 2026-12-14T00:00:00Z: **2**.');
    expect(r.body).toContain('More than one run in 7 days needed the retry (#914)');
    expect(r.stdout).toContain('2 run(s) needed the sign-in retry in the last 7 days');
  });

  it('labels nothing when this is the only run of the last 7 days that needed it', () => {
    const r = report({ issue: 31, pages: [[retried(10)]] });
    expect(r.status).toBe(0);
    expect(r.calls).not.toContainEqual(expect.stringMatching(/^issue edit/));
    expect(r.body).toContain(': **1**.');
  });

  it('says when the run failed even after the retry', () => {
    expect(report({ issue: 31, outcome: 'failure' }).body).toContain(
      'and the run failed (the retry did not pass, or a later check failed).'
    );
  });

  it('fails, commenting nothing, when the earlier comments cannot be read', () => {
    const r = report({ issue: 31, apiFails: true });
    expect(r.status).not.toBe(0);
    expect(r.calls).not.toContainEqual(expect.stringMatching(/^issue (comment|edit)/));
    expect(r.body).toBe('');
  });
});
