import { defineConfig } from 'tsdown';
import { allowedImports, es5 } from '../../tsdown.shared.ts';

export default defineConfig({
  entry: { index: 'src/index.ts', 'web/index': 'src/web/index.ts', noop: 'src/noop.ts' },
  format: 'esm',
  // Runs inside apps, including older TV browser engines (Chrome 47) and Hermes: the plugin
  // lowers the output to ES5 syntax.
  target: 'es2015',
  plugins: [es5()],
  platform: 'neutral',
  dts: true,
  deps: { onlyImport: allowedImports(import.meta.dirname) },
  clean: true,
  fixedExtension: false,
});
