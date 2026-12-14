import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ES5_ENTRIES, checkEs5, checkEs5Script, pageScripts } from './check-es5.ts';

const packagesDir = join(import.meta.dirname, '../../packages');

/** The built files of a package's `exports` (its `default` conditions). */
function exportedFiles(name: string): string[] {
  const pkg = JSON.parse(readFileSync(join(packagesDir, name, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { default?: string }>;
  };
  return Object.values(pkg.exports)
    .map((target) => (typeof target === 'string' ? target : target.default))
    .filter((file): file is string => file?.endsWith('.js') === true)
    .map((file) => `packages/${name}/${file.replace(/^\.\//, '')}`);
}

describe('ES5 syntax check', () => {
  it('accepts ES5 with module syntax and collects relative imports', () => {
    const { error, imports } = checkEs5(
      [
        "import { a } from './a.js';",
        "import 'pkg';",
        "export * from './b.js';",
        'export var x = 1;',
        'export function f() { return a; }',
        'export default function () {}',
        'export { x as y };',
      ].join('\n'),
    );
    expect(error).toBeUndefined();
    expect(imports).toEqual(['./a.js', './b.js']);
  });

  it.each([
    ['arrow functions', 'var f = () => 1;'],
    ['let', 'let x = 1;'],
    ['classes', 'export class A {}'],
    ['template literals', 'var s = `x`;'],
    ['async functions', 'async function f() {}'],
    ['object spread', 'var o = { ...p };'],
    ['optional chaining', 'var v = a?.b;'],
  ])('rejects %s', (_, code) => {
    expect(checkEs5(code).error).toMatch(/\(\d+:\d+\)/);
  });

  it('accepts the in-page agent script', async () => {
    const scripts = await pageScripts();
    expect(Object.keys(scripts)).toEqual(['@toets/core/web AGENT_SCRIPT']);
    for (const code of Object.values(scripts)) expect(checkEs5Script(code)).toBeUndefined();
    expect(checkEs5Script('(() => 1)()')).toMatch(/\(1:\d+\)/);
  });
});

describe('ES5 entries', () => {
  it.each(['sdk', 'sdk-react-native'])('cover every entry @toets/%s ships into apps', (name) => {
    expect(ES5_ENTRIES).toEqual(expect.arrayContaining(exportedFiles(name)));
  });
});
