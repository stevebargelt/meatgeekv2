/**
 * #908: specs read the workflow a merge will install.
 *
 * An agent stages a workflow change at .github/staged-workflows/<name>; the merge
 * moves it over .github/workflows/<name>. A spec that read the installed copy
 * tested the old workflow on the pull request and met the new one first on main
 * (#901 turned main red that way). workflowPath() picks the staged copy while one
 * exists, and every spec reads workflows through it.
 */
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

describe('#908: no spec reads .github/workflows/ directly', () => {
  // A line that names .github/workflows as a string is a read of the installed
  // copy, the way specs read workflows before #908. The one exception is a path
  // as data: a list element alone on its line (a changed file, a push filter).
  const isPathData = (line: string) => /^\s*['"]\.github\/workflows\/[^'"]*['"],?\s*$/.test(line);
  const directReads = (text: string) =>
    text
      .split('\n')
      .filter(
        line =>
          /['"]\.github['"]\s*,\s*['"]workflows['"]/.test(line) ||
          (/['"]\.github\/workflows/.test(line) && !isPathData(line))
      );
  const specs = fs
    .readdirSync(__dirname)
    .filter(f => f.endsWith('.spec.ts') && f !== 'workflow-file.spec.ts');

  it.each(specs)('%s', file => {
    expect(directReads(fs.readFileSync(path.join(__dirname, file), 'utf8'))).toEqual([]);
  });

  it('catches each form specs used before #908, and lets a path as data through', () => {
    const old = [
      "const WORKFLOWS = path.join(REPO_ROOT, '.github', 'workflows');",
      "const dir = path.join(REPO_ROOT, '.github/workflows');",
      "const ci = load('.github/workflows/ci.yml') as Workflow;",
      "const INSTALLED = '.github/workflows/ios.yml';",
      "const WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/app-deploy-prod.yml'];",
    ];
    for (const line of old) expect(directReads(line)).toEqual([line]);
    expect(directReads("      '.github/workflows/ios.yml',")).toEqual([]);
    expect(directReads(' * merge moves it over .github/workflows/mutation.yml')).toEqual([]);
  });
});
