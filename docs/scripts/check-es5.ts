/**
 * Checks that code toets ships into apps parses as ES5, the syntax of the oldest TV engines
 * toets supports (Chrome 47 on Tizen 3). Starts at the browser entries in `dist/` and follows
 * their relative imports. `import` and `export` are allowed: the app's bundler resolves them.
 * Run after `pnpm build`.
 *
 *   node scripts/check-es5.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Node, parse } from 'acorn';

const repoDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** Built files apps load, relative to the repo. */
export const ES5_ENTRIES = [
  'packages/sdk/dist/index.js',
  'packages/sdk/dist/web/index.js',
  'packages/sdk/dist/noop.js',
  'packages/sdk-react-native/dist/index.js',
  'packages/sdk-react-native/dist/noop.js',
  'packages/protocol/dist/index.js',
];

interface ModuleNode extends Node {
  readonly source?: { readonly value: unknown } | null;
  readonly declaration?: Node | null;
}

/**
 * Checks one module: the ES5 syntax error with its line and column, or `undefined` if it
 * parses. Also returns the relative modules it imports.
 */
export function checkEs5(code: string): { error?: string; imports: string[] } {
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const imports: string[] = [];
  // Blank out module syntax, keeping offsets so positions still match the file.
  let script = code;
  const blank = (start: number, end: number, fill = ''): void => {
    script = script.slice(0, start) + fill.padEnd(end - start, ' ') + script.slice(end);
  };
  for (const node of program.body as ModuleNode[]) {
    const source = node.source?.value;
    if (typeof source === 'string' && source.startsWith('.')) imports.push(source);
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') {
      blank(node.start, node.end);
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) blank(node.start, node.declaration.start);
      else blank(node.start, node.end);
    } else if (node.type === 'ExportDefaultDeclaration' && node.declaration) {
      blank(node.start, node.declaration.start, 'var _=');
    }
  }
  try {
    parse(script, { ecmaVersion: 5, sourceType: 'script', locations: true });
    return { imports };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), imports };
  }
}

/** Every ES5 syntax error in the entries and the modules they import, as `file: message`. */
export function checkEntries(entries: readonly string[] = ES5_ENTRIES): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const name = relative(repoDir, file);
    if (!existsSync(file)) {
      errors.push(`${name}: missing; run \`pnpm build\` first`);
      return;
    }
    const { error, imports } = checkEs5(readFileSync(file, 'utf8'));
    if (error) errors.push(`${name}: ${error}`);
    for (const next of imports) visit(join(dirname(file), next));
  };
  for (const entry of entries) visit(join(repoDir, entry));
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = checkEntries();
  if (errors.length > 0) {
    for (const error of errors) console.error(`es5: ${error}`);
    console.error(
      'es5: code apps load must parse as ES5; lower it in the build (`es5()` in tsdown.shared.ts)',
    );
    process.exit(1);
  }
  console.log(`es5: ${ES5_ENTRIES.length} entries and their imports parse as ES5 | ok`);
}
