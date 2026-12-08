/**
 * #830 — the Lock-screen Activity is one module: code outside this folder
 * reaches it only through its interface file, lock-screen-activity.ts. The
 * mechanics (cook-activity*.ts) are its implementation, and no caller
 * outside imports them.
 */
import * as fs from 'fs';
import * as path from 'path';

// Stryker's sandbox copies only the source it mutates, so a source-text test
// would read a partial tree there.
const itOnSourceText = process.env['STRYKER_MUTATOR_WORKER'] ? it.skip : it;

const FOLDER = __dirname;
const INTERFACE = path.join(FOLDER, 'lock-screen-activity.ts');
const API = path.resolve(__dirname, '../../../..');

/**
 * Outside files allowed to import a mechanics file, and why. contract.spec.ts
 * validates the payloads the mechanics build (content state, push-to-start,
 * the restart's end) against the OpenAPI contract, which needs them as built.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  'src/contract/contract.spec.ts': 'validates the built payloads against the OpenAPI contract',
};

function typeScriptFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' ? [] : typeScriptFiles(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Each module a file names in an import, export-from, require, import() or jest.mock. */
function specifiers(source: string): string[] {
  const pattern = /(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|\bjest\.mock\(\s*)['"]([^'"]+)['"]/g;
  return [...source.matchAll(pattern)].map(match => match[1]);
}

/** Every import of a file in this folder, from a file outside it, resolved. */
function importsIntoFolder(): Array<{ from: string; to: string }> {
  return typeScriptFiles(API)
    .filter(file => !file.startsWith(FOLDER + path.sep))
    .flatMap(file =>
      specifiers(fs.readFileSync(file, 'utf8'))
        .filter(spec => spec.startsWith('.'))
        .map(spec => path.resolve(path.dirname(file), spec))
        .filter(target => target.startsWith(FOLDER + path.sep))
        .map(target => ({
          from: path.relative(API, file),
          to: path.relative(FOLDER, target.endsWith('.ts') ? target : `${target}.ts`),
        }))
    );
}

describe('the Lock-screen Activity boundary', () => {
  itOnSourceText('code outside lock-screen/ imports only lock-screen-activity.ts', () => {
    const imports = importsIntoFolder();
    const interfaceName = path.relative(FOLDER, INTERFACE);

    const breaches = imports.filter(i => i.to !== interfaceName && !(i.from in ALLOWED));

    expect(breaches).toEqual([]);
  });

  itOnSourceText('the rule reads real imports (the handlers and main.ts are found)', () => {
    const importers = new Set(importsIntoFolder().map(i => i.from));

    expect([...importers]).toEqual(
      expect.arrayContaining([
        'src/main.ts',
        'src/functions/cooks/start-cook.ts',
        'src/functions/cooks/stop-cook.ts',
        'src/functions/cooks/record-targets-reached.ts',
        'src/functions/cooks/restart-cook-activities.ts',
      ])
    );
  });

  itOnSourceText('each allowed exception still imports a mechanics file', () => {
    const interfaceName = path.relative(FOLDER, INTERFACE);
    const stillNeeded = new Set(
      importsIntoFolder()
        .filter(i => i.to !== interfaceName)
        .map(i => i.from)
    );

    expect(Object.keys(ALLOWED).filter(file => !stillNeeded.has(file))).toEqual([]);
  });
});
