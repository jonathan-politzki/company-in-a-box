#!/usr/bin/env node
// Build Pivot for Vercel as a prebuilt deployment (.vercel/output):
// one function holding the whole app, the dashboard's static assets, and a
// schedule that drains the job queue every minute.
//   node scripts/build-vercel.mjs && vercel deploy --prebuilt --prod
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '.vercel', 'output');
const fn = join(out, 'functions', 'index.func');

execSync('npm --prefix web run build', { cwd: root, stdio: 'inherit' });
rmSync(out, { recursive: true, force: true });
mkdirSync(join(fn, 'app'), { recursive: true });

await build({
  entryPoints: [join(root, 'src', 'vercel.ts')],
  outfile: join(fn, 'app', 'index.mjs'), // one level down, so the app's root (..) is the function folder
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: 'inline',
  // The embedded database is for local use only; pg-native is optional.
  external: ['@electric-sql/pglite', '@electric-sql/pglite-pgvector', 'pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
});

// Files the app reads at run time, at the same paths relative to its root.
for (const dir of ['migrations', 'playbooks']) cpSync(join(root, dir), join(fn, dir), { recursive: true });
cpSync(join(root, 'web', 'dist'), join(fn, 'web', 'dist'), { recursive: true });
writeFileSync(join(fn, 'package.json'), JSON.stringify({ type: 'module' }));
writeFileSync(
  join(fn, '.vc-config.json'),
  JSON.stringify({ runtime: 'nodejs22.x', handler: 'app/index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, supportsResponseStreaming: true, maxDuration: 300, memory: 1024 }, null, 2),
);

// Hashed dashboard assets are served straight from the edge; everything else goes to the app.
if (existsSync(join(root, 'web', 'dist', 'assets'))) cpSync(join(root, 'web', 'dist', 'assets'), join(out, 'static', 'assets'), { recursive: true });
writeFileSync(
  join(out, 'config.json'),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: '^/assets/(.*)$', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, continue: true },
        { handle: 'filesystem' },
        { src: '/(.*)', dest: '/index' },
      ],
      crons: [{ path: '/internal/tick', schedule: process.env.PIVOT_TICK_SCHEDULE || '* * * * *' }],
    },
    null,
    2,
  ),
);
console.log('Built .vercel/output');
