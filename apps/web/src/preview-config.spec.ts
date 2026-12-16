import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SHA_VARIABLES } from '../build/version-json';
import { parseConfig } from './config/config';

/**
 * A Vercel preview (agent-vercel-preview.yml) and production are the same
 * build: the API and sign-in hosts come only from the committed
 * public/config.json, fetched at runtime, never from a Vercel environment
 * variable. So no Preview environment variable can point a preview at another
 * API or tenant, and that file must name dev (#969).
 */
const WEB = resolve(__dirname, '..');
const parsed: unknown = JSON.parse(readFileSync(join(WEB, 'public/config.json'), 'utf8'));
const result = parseConfig(parsed);
if (result.kind === 'invalid') {
  throw new Error(`public/config.json: ${result.problems.join(' ')}`);
}
const config = result.config;

/** The dev Function App (Terraform: meatgeek-v2-dev-func-<suffix>). */
const DEV_API_HOST = /^meatgeek-v2-dev-func-[0-9a-f]+\.azurewebsites\.net$/;
/** The dev API's Easy Auth settings, as Terraform applies them to dev. */
const devTfvars = readFileSync(join(WEB, '../infrastructure/environments/dev.tfvars'), 'utf8');
function tfvar(name: string): string {
  const match = new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, 'm').exec(devTfvars);
  if (!match) throw new Error(`dev.tfvars sets no ${name}`);
  return match[1];
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs|cjs|html)$/.test(name) && !/\.spec\.tsx?$/.test(name) ? [path] : [];
  });
}

// #1020: under `nx run web:mutate` Stryker scans its sandbox copies, whose
// instrumentation reads `process.env.__STRYKER_ACTIVE_MUTANT__`, so the scan
// below would list every mutated file and fail the initial test run. A
// source-text scan kills no mutant anyway. Stryker's core sets
// STRYKER_MUTATOR_WORKER in each worker; `nx test web` still runs the scan.
const itOnSourceText = process.env['STRYKER_MUTATOR_WORKER'] ? it.skip : it;

describe('what a preview build reads', () => {
  itOnSourceText('reads no environment variable in the app, its build plugins or its HTML', () => {
    const files = [
      ...sourceFiles(join(WEB, 'src')),
      ...sourceFiles(join(WEB, 'build')),
      join(WEB, 'index.html'),
      join(WEB, 'silent-renew.html'),
    ];
    const readers = files
      .filter(file => /import\.meta\.env|process\.env/.test(readFileSync(file, 'utf8')))
      .map(file => relative(WEB, file));
    expect(readers).toEqual([]);
  });

  it('passes the environment at build time only to version.json, which reads the commit', () => {
    const vite = readFileSync(join(WEB, 'vite.config.ts'), 'utf8');
    expect(vite.match(/process\.env|import\.meta\.env|loadEnv|\bdefine\s*:/g)).toEqual([
      'process.env',
    ]);
    expect(vite).toContain('versionJson(process.env)');
    expect([...SHA_VARIABLES]).toEqual(['VERCEL_GIT_COMMIT_SHA', 'GITHUB_SHA']);
  });
});

describe('public/config.json, which every preview serves', () => {
  it('calls the dev API', () => {
    const url = new URL(config.apiBaseUrl);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toMatch(DEV_API_HOST);
    expect(url.hostname).not.toMatch(/prod/);
  });

  it('signs in with the tenant and for the API registration that dev Easy Auth accepts', () => {
    expect(config.tenantId).toBe(tfvar('functions_auth_tenant_id'));
    expect(config.apiScope).toBe(`api://${tfvar('functions_auth_client_id')}/access_as_user`);
  });
});
