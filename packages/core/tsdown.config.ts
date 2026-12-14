import { defineConfig } from 'tsdown';
import { allowedImports } from '../../tsdown.shared.ts';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/runner/index.ts',
    'src/testing/index.ts',
    'src/web/index.ts',
    // The process reaper runs on plain Node: see `src/process/reaper.ts`.
    'src/process/reaper-main.ts',
  ],
  format: 'esm',
  dts: true,
  deps: { onlyImport: allowedImports(import.meta.dirname) },
  clean: true,
  fixedExtension: false,
});
