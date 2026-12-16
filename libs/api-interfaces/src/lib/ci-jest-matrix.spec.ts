/**
 * #949: every Jest project is linted and tested in ci.yml's lint-and-test
 * matrix. A new Nx library (libs/live-proofs was the first after this spec)
 * whose project is missing there would have its lint and tests never run in
 * CI, so this fails until it is listed.
 *
 * Reads .github/staged-workflows/ci.yml while one exists, else the installed one.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { readWorkflow } from './workflow-file.testing';

const REPO_ROOT = path.resolve(__dirname, '../../../../');

/** `value[key]` when `value` is an object, else undefined (no type assertion). */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

/** Nx projects under apps/ and libs/ with a `test` target run by @nx/jest. */
function jestProjects(): string[] {
  const names: string[] = [];
  for (const top of ['apps', 'libs']) {
    for (const dir of fs.readdirSync(path.join(REPO_ROOT, top))) {
      const file = path.join(REPO_ROOT, top, dir, 'project.json');
      if (!fs.existsSync(file)) continue;
      const project: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      const name = field(project, 'name');
      const executor = field(field(field(project, 'targets'), 'test'), 'executor');
      if (typeof name === 'string' && executor === '@nx/jest:jest') names.push(name);
    }
  }
  return names.sort();
}

describe('ci.yml lint-and-test matrix (#949)', () => {
  const ci: unknown = yaml.load(readWorkflow('ci.yml'));
  const listed = field(
    field(field(field(field(ci, 'jobs'), 'lint-and-test'), 'strategy'), 'matrix'),
    'project'
  );
  const matrix = Array.isArray(listed)
    ? listed.filter((p): p is string => typeof p === 'string')
    : [];

  it('finds the Jest projects, live-proofs among them', () => {
    expect(jestProjects()).toEqual(expect.arrayContaining(['api', 'web', 'live-proofs']));
  });

  it('lists every Jest project', () => {
    expect([...matrix].sort()).toEqual(expect.arrayContaining(jestProjects()));
  });
});
