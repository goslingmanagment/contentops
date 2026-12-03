// Production bundle: workspace packages (raw .ts) go inside, npm dependencies stay external.
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

const root = new URL('.', import.meta.url).pathname
const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8'))
const external = Object.keys(pkg.dependencies).filter((name) => !name.startsWith('@contentops/'))

// dist/main.js — every role of the image; dist/db.js — the `contentops-db` command
// (bootstrap, reset-password) for the deploy, next to the migrations (MIGRATIONS_DIR);
// dist/ops.js — the owner's storage commands (verify-blobs, purge-blobs); dist/smoke.js — the
// smoke checks of stage 6 (ops/smoke.sh). The fictional catalog (`src/seed.ts`, with the dev
// password of its people) is not in the image: the VM holds the real base since stage 3; the
// dev stand and the tests run it from the source (`pnpm --filter @contentops/server seed`).
await build({
  absWorkingDir: root,
  entryPoints: {
    main: 'src/main.ts',
    db: '../../packages/db/src/cli.ts',
    ops: 'src/ops-cli.ts',
    smoke: 'src/smoke/run.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  external,
  logLevel: 'info',
})
