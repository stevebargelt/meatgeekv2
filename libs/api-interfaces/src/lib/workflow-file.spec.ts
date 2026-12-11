/**
 * #908: specs read the workflow a merge will install.
 *
 * An agent stages a workflow change at .github/staged-workflows/<name>; the merge
 * moves it over .github/workflows/<name>. A spec that read the installed copy
 * tested the old workflow on the pull request and met the new one first on main
 * (#901 turned main red that way). workflowPath() picks the staged copy while one
 * exists, and every spec reads workflows through it.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readWorkflow, workflowNames, workflowPath } from './workflow-file.testing';

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-file-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

describe('#908: workflowPath / readWorkflow', () => {
  it('reads the staged copy when both copies exist and differ', () => {
    const root = fixture({
      '.github/workflows/a.yml': 'installed\n',
      '.github/staged-workflows/a.yml': 'staged\n',
    });
    expect(workflowPath('a.yml', root)).toBe(path.join(root, '.github/staged-workflows/a.yml'));
    expect(readWorkflow('a.yml', root)).toBe('staged\n');
  });

  it('reads the installed copy when nothing is staged for that name', () => {
    const root = fixture({
      '.github/workflows/a.yml': 'installed\n',
      '.github/staged-workflows/b.yml': 'staged b\n',
    });
    expect(workflowPath('a.yml', root)).toBe(path.join(root, '.github/workflows/a.yml'));
    expect(readWorkflow('a.yml', root)).toBe('installed\n');
  });

  it('reads a workflow that is only staged (new, not installed yet)', () => {
    const root = fixture({ '.github/staged-workflows/new.yml': 'new\n' });
    expect(readWorkflow('new.yml', root)).toBe('new\n');
  });

  it('fails on a workflow in neither place, naming the installed path', () => {
    const root = fixture({ '.github/workflows/a.yml': 'x\n' });
    expect(() => readWorkflow('missing.yml', root)).toThrow(/\.github\/workflows\/missing\.yml/);
  });

  it('takes a file name only, never a path', () => {
    expect(() => workflowPath('../workflows/a.yml')).toThrow(/file name/);
    expect(() => workflowPath('.github/workflows/a.yml')).toThrow(/file name/);
  });

  it('finds the real ios-live-proof.yml in this repository', () => {
    expect(readWorkflow('ios-live-proof.yml')).toMatch(/^jobs:/m);
  });
});

describe('#908: workflowNames', () => {
  it('lists the YAML files of both directories once each, sorted', () => {
    const root = fixture({
      '.github/workflows/b.yml': 'x\n',
      '.github/workflows/a.yaml': 'x\n',
      '.github/workflows/notes.md': 'x\n',
      '.github/staged-workflows/b.yml': 'y\n',
      '.github/staged-workflows/c.yml': 'y\n',
    });
    expect(workflowNames(root)).toEqual(['a.yaml', 'b.yml', 'c.yml']);
  });

  it('works with no staged directory', () => {
    const root = fixture({ '.github/workflows/a.yml': 'x\n' });
    expect(workflowNames(root)).toEqual(['a.yml']);
  });

  it('fails when .github/workflows is unreadable, so a listing cannot pass by finding nothing', () => {
    const root = fixture({ 'README.md': 'x\n' });
    expect(() => workflowNames(root)).toThrow();
  });
});

describe('#908: no test reads .github/workflows/ directly', () => {
  // A string naming .github/workflows is a read of the installed copy, the way
  // tests read workflows before #908: quoted with ', " or `, as one path or as
  // path.join's '.github', 'workflows' (split across lines or not). Two
  // exceptions, both a path as data: a list element alone on its line (a
  // changed file, a push filter) unless the line before opens a call; and a
  // line that carries the marker comment below, or follows a line that starts
  // with it (the staged-first lookup itself, or a path as data), with a reason.
  const Q = '[\'"`]';
  const MARKER = '// #908: not a direct read';
  const JOIN = new RegExp(`${Q}\\.github${Q}\\s*,\\s*${Q}workflows${Q}`, 'g');
  const PATH = new RegExp(`(?:${Q}|\\}/)(?:\\./)?\\.github/workflows`);
  const LIST_ELEMENT = new RegExp(`^\\s*${Q}\\.github/workflows/[^'"\`]*${Q},?\\s*$`);
  const directReads = (text: string): string[] => {
    const lines = text.split('\n');
    const lineAt = (offset: number) => text.slice(0, offset).split('\n').length - 1;
    const hits = new Set<number>();
    for (const m of text.matchAll(JOIN)) hits.add(lineAt(m.index ?? 0));
    lines.forEach((line, i) => {
      const marked = line.includes(MARKER) || (lines[i - 1] ?? '').trim().startsWith(MARKER);
      if (!PATH.test(line) || marked) return;
      const opensCall = (lines[i - 1] ?? '').trimEnd().endsWith('(');
      if (LIST_ELEMENT.test(line) && !opensCall) return;
      hits.add(i);
    });
    return [...hits].sort((a, b) => a - b).map(i => lines[i] ?? '');
  };

  // Every JavaScript and TypeScript test file in the repository.
  const REPO_ROOT = path.resolve(__dirname, '../../../../');
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const tests = listed.stdout
    .split('\0')
    .filter(f => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f))
    .filter(f => f !== 'libs/api-interfaces/src/lib/workflow-file.spec.ts');

  it('finds the test files to scan, the specs of this directory among them', () => {
    expect(listed.status).toBe(0);
    expect(tests).toContain('libs/api-interfaces/src/lib/ci-check-job.spec.ts');
    expect(tests).toContain('tools/test-repeat/test/registry.test.mjs');
  });

  it.each(tests)('%s', file => {
    expect(directReads(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))).toEqual([]);
  });

  it('catches each form tests used before #908, and lets a path as data through', () => {
    const old = [
      "const WORKFLOWS = path.join(REPO_ROOT, '.github', 'workflows');",
      "const dir = path.join(REPO_ROOT, '.github/workflows');",
      "const ci = load('.github/workflows/ci.yml') as Workflow;",
      "const INSTALLED = '.github/workflows/ios.yml';",
      "const WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/app-deploy-prod.yml'];",
      'const ci = readFileSync(`${ROOT}/.github/workflows/ci.yml`);',
      "const ci = readFileSync('./.github/workflows/ci.yml');",
      "const text = readFileSync(path.join(REPO_ROOT, '.github/workflows/test-repeat.yml'), 'utf8');",
    ];
    for (const line of old) expect(directReads(line)).toEqual([line]);
    // path.join split across lines: the line that opens the pair.
    expect(
      directReads("path.join(\n  REPO_ROOT,\n  '.github',\n  'workflows',\n  'ci.yml'\n)")
    ).toEqual(["  '.github',"]);
    // A path alone on its line as a call's first argument is a read.
    expect(directReads("readFileSync(\n  '.github/workflows/ci.yml',\n  'utf8'\n)")).toEqual([
      "  '.github/workflows/ci.yml',",
    ]);
    expect(directReads("const paths = [\n  '.github/workflows/ios.yml',\n];")).toEqual([]);
    expect(
      directReads(`selectSuites({ changedFiles: ['.github/workflows/x.yml'] }); ${MARKER}`)
    ).toEqual([]);
    expect(directReads(' * merge moves it over .github/workflows/mutation.yml')).toEqual([]);
    expect(
      directReads(
        `  ${MARKER}: the lookup itself\n  const p = path.join(ROOT, '.github/workflows', name);`
      )
    ).toEqual([]);
    // The marker covers the next line only.
    expect(
      directReads(`${MARKER}: one\nconst a = 1;\nconst p = '.github/workflows/ci.yml';`)
    ).toEqual(["const p = '.github/workflows/ci.yml';"]);
  });
});
