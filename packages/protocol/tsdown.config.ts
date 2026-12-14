import { defineConfig } from 'tsdown';
import { allowedImports, es5 } from '../../tsdown.shared.ts';

export default defineConfig({
  // One build so all entries share chunks: `ProtocolError` and friends must be the same
  // class whether imported from the main entry or thrown by the host.
  entry: {
    index: 'src/index.ts',
    'server/index': 'src/server/index.ts',
    'conformance/index': 'src/conformance/index.ts',
    'conformance/cli': 'src/conformance/cli.ts',
  },
  format: 'esm',
  // The main entry is bundled into apps, including older TV engines (Chrome 47) and Hermes:
  // its chunks are lowered to ES5 syntax. The host entries run on Node.
  target: 'es2015',
  plugins: [es5(['index'])],
  platform: 'node',
  dts: true,
  deps: { onlyImport: allowedImports(import.meta.dirname) },
  clean: true,
  fixedExtension: false,
});
