/**
 * #936: liveProofHelpers counts a script only where it runs, never where a
 * comment or a paths filter names it, so a script that is only mentioned
 * never becomes a helper the path lists must watch.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { liveProofHelpers } from './ios-live-proof-helpers.testing';

function fixture(runner: string, workflow: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-proof-helpers-'));
  const scripts = path.join(root, 'apps/ios/scripts');
  fs.mkdirSync(path.join(scripts, 'test'), { recursive: true });
  for (const f of ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'test/a.test.mjs']) {
    fs.writeFileSync(path.join(scripts, f), '');
  }
  fs.writeFileSync(path.join(scripts, 'run-live-proof.sh'), runner);
  // The staged copy: readWorkflow reads it first (#908).
  fs.mkdirSync(path.join(root, '.github/staged-workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, '.github/staged-workflows/ios-live-proof.yml'), workflow);
  return root;
}

describe('#936: liveProofHelpers', () => {
  it('counts a script the runner or a run: step runs, not one a comment or paths filter names', () => {
    const runner = [
      '#!/bin/bash',
      '# apps/ios/scripts/c.mjs is mentioned only here',
      'node "$REPO_ROOT/apps/ios/scripts/a.mjs"',
    ].join('\n');
    const workflow = [
      'on:',
      '  push:',
      '    paths:',
      "      - 'apps/ios/scripts/d.mjs'",
      'jobs:',
      '  proof:',
      '    steps:',
      '      - run: |',
      '          # apps/ios/scripts/c.mjs is mentioned only here too',
      '          node apps/ios/scripts/b.mjs',
    ].join('\n');
    const root = fixture(runner, workflow);
    try {
      expect(liveProofHelpers(root)).toEqual(['apps/ios/scripts/a.mjs', 'apps/ios/scripts/b.mjs']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
