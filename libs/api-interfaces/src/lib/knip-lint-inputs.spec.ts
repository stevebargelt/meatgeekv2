/**
 * A `lint` target that runs knip over the whole repository (`npx knip` without
 * `--workspace`) reads every TypeScript project: a change in any of them can
 * flip its result (an export one project stops or starts importing). Nx
 * replays a cached lint pass unless the target's `inputs` name every such
 * project, so each one must be listed (#1039: live-proofs was left out of
 * api-interfaces' and api-specs' inputs).
 *
 * Reads the committed project.json files as text; nothing is run.
 */
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../../../');

interface ProjectInput {
  projects?: string | string[];
  input?: string;
}
interface ProjectJson {
  name: string;
  targets?: {
    lint?: {
      inputs?: (string | ProjectInput)[];
      options?: { command?: string; commands?: string[] };
    };
  };
}

interface Project {
  root: string;
  json: ProjectJson;
}

function readProjectJson(root: string): ProjectJson {
  const json: ProjectJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, root, 'project.json'), 'utf8')
  );
  return json;
}

function readProjects(): Project[] {
  return ['apps', 'libs'].flatMap(dir =>
    fs
      .readdirSync(path.join(REPO_ROOT, dir))
      .map(name => `${dir}/${name}`)
      .filter(root => fs.existsSync(path.join(REPO_ROOT, root, 'project.json')))
      .map(root => ({ root, json: readProjectJson(root) }))
  );
}

/** A TypeScript project is a Nx project with a tsconfig.json at its root. */
function typeScriptProjectNames(projects: Project[]): string[] {
  return projects
    .filter(p => fs.existsSync(path.join(REPO_ROOT, p.root, 'tsconfig.json')))
    .map(p => p.json.name)
    .sort();
}

/** True when the lint command runs knip with no `--workspace` limit. */
function runsWholeRepoKnip(json: ProjectJson): boolean {
  const options = json.targets?.lint?.options;
  const commands = [options?.command ?? '', ...(options?.commands ?? [])];
  return commands
    .flatMap(c => c.split(/&&|\|\||;/))
    .some(part => /\bknip\b/.test(part) && !/--workspace\b|\s-W\b/.test(part));
}

/** Project names the lint target's `{ projects, input: "default" }` inputs cover. */
function lintInputProjects(json: ProjectJson): string[] {
  return (json.targets?.lint?.inputs ?? [])
    .filter((i): i is ProjectInput => typeof i === 'object' && i.input === 'default')
    .flatMap(i => (Array.isArray(i.projects) ? i.projects : i.projects ? [i.projects] : []));
}

describe('a lint target running whole-repository knip lists every TypeScript project in its inputs (#1039)', () => {
  const projects = readProjects();
  const tsProjects = typeScriptProjectNames(projects);
  const wholeRepo = projects.filter(p => runsWholeRepoKnip(p.json));

  it('finds the TypeScript projects and the whole-repository knip libraries', () => {
    expect(tsProjects).toEqual(
      expect.arrayContaining([
        'api',
        'web',
        'web-e2e',
        'api-interfaces',
        'api-specs',
        'live-proofs',
      ])
    );
    expect(wholeRepo.map(p => p.json.name).sort()).toEqual(
      expect.arrayContaining(['api-interfaces', 'api-specs', 'live-proofs'])
    );
  });

  it('each one names every TypeScript project in its lint inputs', () => {
    const gaps = wholeRepo
      .map(p => ({
        project: p.json.name,
        missing: tsProjects.filter(ts => !lintInputProjects(p.json).includes(ts)),
      }))
      .filter(g => g.missing.length > 0);
    expect(gaps).toEqual([]);
  });

  describe('the detectors', () => {
    const lint = (command: string, inputs: (string | ProjectInput)[] = []): ProjectJson => ({
      name: 'x',
      targets: { lint: { inputs, options: { command } } },
    });

    it('counts knip without --workspace as whole-repository', () => {
      expect(runsWholeRepoKnip(lint('node check.mjs libs/x && npx knip --no-config-hints'))).toBe(
        true
      );
    });

    it('does not count knip limited to one workspace', () => {
      expect(
        runsWholeRepoKnip(
          lint('node check.mjs apps/api && npx knip --no-config-hints --workspace apps/api')
        )
      ).toBe(false);
    });

    it('does not count a lint without knip', () => {
      expect(runsWholeRepoKnip(lint('node check.mjs apps/web-e2e'))).toBe(false);
    });

    it('reads only the default-input project lists', () => {
      const json = lint('npx knip', [
        'default',
        { projects: ['a', 'b'], input: 'default' },
        { projects: 'c', input: 'default' },
        { projects: ['d'], input: 'production' },
      ]);
      expect(lintInputProjects(json)).toEqual(['a', 'b', 'c']);
    });
  });
});
