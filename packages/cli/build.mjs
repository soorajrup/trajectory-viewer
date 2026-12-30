// Bundle the commands into one file that runs on Node 18+ with nothing beside it.
//
//   node build.mjs [outfile]
//
// The default outfile is where the launcher looks for it. The analysis
// library and its one dependency are compiled in.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const launcher = resolve(here, '../../launcher/src/trajectory_review');
const outfile = resolve(process.argv[2] ?? resolve(launcher, 'analysis_cli.mjs'));

// One version for the whole tool: the launcher's.
const version = /__version__\s*=\s*"([^"]+)"/.exec(readFileSync(resolve(launcher, '__init__.py'), 'utf8'))?.[1] ?? '0.0.0';

await build({
  entryPoints: [resolve(here, 'src/main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  legalComments: 'none',
  define: { __TRAJECTORY_REVIEW_VERSION__: JSON.stringify(version) },
  logLevel: 'warning',
});
console.log(`Commands bundled to ${outfile}`);
