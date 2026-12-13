const { build } = require('esbuild');

build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['vscode'],
  sourcemap: true,
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
