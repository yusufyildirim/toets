import { describe, expect, it } from 'vitest';
import { checkEs5 } from './check-es5.ts';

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
});
