import { build } from 'esbuild';
import { resolve } from 'node:path';

const root = process.cwd();

await Promise.all([
  build({
    entryPoints: [resolve(root, 'src/background/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    outfile: resolve(root, 'dist/background.js'),
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(root, 'src/content/index.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    outfile: resolve(root, 'dist/content.js'),
    sourcemap: false,
  }),
]);

console.log('Bundled background.js and content.js into dist/');
