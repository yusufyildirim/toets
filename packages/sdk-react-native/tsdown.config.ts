import { defineConfig } from 'tsdown';
import { allowedImports, es5 } from '../../tsdown.shared.ts';

export default defineConfig({
  entry: { index: 'src/index.ts', noop: 'src/noop.ts' },
  format: 'esm',
  // Runs inside apps on Hermes and, through react-native-web, on TV browser engines as old as
  // Chrome 47: the plugin lowers the output to ES5 syntax.
  target: 'es2015',
  plugins: [es5()],
  platform: 'neutral',
  dts: true,
  // `react-native` is an optional peer: web apps alias it to react-native-web.
  deps: { onlyImport: allowedImports(import.meta.dirname, ['react-native']) },
  clean: true,
  fixedExtension: false,
});
