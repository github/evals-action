import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bundledLicenseNotices } from './license-notices.mjs';

// Report downloads always pass skipDecompress: true and extract report.json with node:zlib,
// so unzip-stream (and its missing-license transitive dependencies) never run or belong in dist.
const disableUnzipStream = {
  name: 'disable-unzip-stream',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^unzip-stream$/ }, () => ({
      path: 'unzip-stream',
      namespace: 'disabled-unzip-stream',
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: 'disabled-unzip-stream' }, () => ({
      contents: 'export default { Extract() { throw new Error("unzip-stream is disabled; download artifacts with skipDecompress: true."); } };\n',
      loader: 'js',
    }));
  },
};

const result = await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.cjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  supported: { 'template-literal': false },
  format: 'cjs',
  legalComments: 'external',
  sourcemap: false,
  write: false,
  minify: true,
  metafile: true,
  plugins: [disableUnzipStream],
});
const notices = await bundledLicenseNotices(result.metafile.outputs['dist/index.cjs'].inputs);
const outputs = [
  ...result.outputFiles,
  { path: resolve('dist/THIRD-PARTY-NOTICES.txt'), contents: Buffer.from(notices.text) },
  { path: resolve('dist/bundled-dependencies.json'), contents: Buffer.from(JSON.stringify(notices.inventory, null, 2) + '\n') },
];
for (const output of outputs) {
  if (process.argv.includes('--check')) {
    if (!Buffer.from(output.contents).equals(await readFile(output.path))) throw new Error('Packaged dist is stale. Run pnpm build.');
  } else {
    await mkdir('dist', { recursive: true });
    await writeFile(output.path, output.contents);
  }
}
