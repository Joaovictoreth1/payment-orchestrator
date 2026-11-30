import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

const outdir = 'dist/public';
await mkdir(outdir, { recursive: true });
await build({
  entryPoints: { dashboard: 'frontend/Dashboard.jsx', landing: 'frontend/landing.jsx' },
  bundle: true,
  minify: true,
  jsx: 'automatic',
  outdir,
  platform: 'browser',
});
await Promise.all(['index.html', 'landing.html', 'landing.css'].map((file) =>
  copyFile(`frontend/${file}`, `${outdir}/${file}`)));
