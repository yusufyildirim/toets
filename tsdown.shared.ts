import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync } from '@swc/core';
import type { Rolldown } from 'tsdown';

type OutputChunk = Rolldown.OutputChunk;

interface PackageJson {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

/**
 * Packages a workspace package's emitted JS and `.d.ts` may import: its dependencies and its
 * required peers. Optional peers are excluded because consumers may not install them, so
 * importing one (even types only) breaks their build. Use as tsdown's `deps.onlyImport`; the
 * build fails on any other import.
 *
 * `aliased` lists optional peers imported anyway because every consumer resolves the name,
 * installed or aliased (`react-native` is `react-native-web` in web builds).
 */
export function allowedImports(packageDir: string, aliased: readonly string[] = []): string[] {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageJson;
  const optional = pkg.peerDependenciesMeta ?? {};
  return [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}).filter(
      (name) => optional[name]?.optional !== true || aliased.includes(name),
    ),
  ];
}

/**
 * Lowers emitted chunks to ES5 syntax with SWC, so code bundled into apps parses on the oldest
 * TV engines (Chrome 47 on Tizen 3) even when the app's bundler leaves `node_modules` as is.
 * `import` and `export` stay, for the app's bundler. Helpers are inlined; no runtime dependency.
 *
 * `entries` limits it to the chunks those entries load (by entry name), so host-only entries
 * built in the same graph keep modern syntax. Default: every chunk.
 * `pnpm --filter @toets/docs check:es5` verifies the output.
 */
export function es5(entries?: readonly string[]): Rolldown.Plugin {
  return {
    name: 'toets:es5',
    // Once the output is final: rolldown prints chunks again after `renderChunk`, which turns
    // `{ a: a }` back into `{ a }`.
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter(
        (file): file is OutputChunk =>
          file.type === 'chunk' && !/\.d\.[cm]?ts$/.test(file.fileName),
      );
      const lowered = entries ? reachable(chunks, entries) : undefined;
      for (const chunk of chunks) {
        if (lowered && !lowered.has(chunk.fileName)) continue;
        chunk.code = transformSync(chunk.code, {
          filename: chunk.fileName,
          isModule: true,
          sourceMaps: false,
          jsc: { target: 'es5', parser: { syntax: 'ecmascript' }, externalHelpers: false },
          module: { type: 'es6' },
        }).code;
      }
    },
  };
}

function reachable(chunks: readonly OutputChunk[], entries: readonly string[]): Set<string> {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const seen = new Set<string>();
  const visit = (fileName: string): void => {
    if (seen.has(fileName)) return;
    seen.add(fileName);
    for (const next of byName.get(fileName)?.imports ?? []) visit(next);
  };
  for (const chunk of chunks) {
    if (chunk.isEntry && entries.includes(chunk.name)) visit(chunk.fileName);
  }
  return seen;
}
