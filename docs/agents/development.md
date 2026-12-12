# Local development

Start with the commands in [README.md](../../README.md). Ask before starting a dev or preview server.

Local development uses passkeys. The Astro adapter stores emulated D1 and R2 data under `.cloudflare/state/v3/`. It does not reuse `.wrangler/`. Keep the old state intact and restore an approved backup or site export into the new local runtime. The cf resource CLI has its own default state directory. Do not assume it points at the Astro runtime's data.

## Initialize or migrate local data

By default, dev checks the local database for pending core migrations without applying them. To initialize a fresh local database or upgrade an existing one, first stop any dev or preview processes. For existing data, back up the local database and media, and retain the encryption keys. Then allow migrations for one dev run:

```sh
EMDASH_MIGRATE_LOCAL=1 EMDASH_SITE_URL=http://localhost:4321 pnpm dev
```

Load the site to trigger migrations, then stop dev and restart without `EMDASH_MIGRATE_LOCAL`. The flag has no effect on builds or on the built Worker.

## Build, preview, and types

`pnpm build` uses disposable local bindings for prerendering and never opens the working local database. It writes the Worker to `.cloudflare/output/v1/` and the migration manifest to `.emdash/migrations.json`. `pnpm preview` runs that Worker locally against the same persisted D1 and R2 state as dev. It checks migrations without applying them, so initialize or upgrade the local database in dev first. Use a separate workspace to preview without sharing dev data. `cf previews deploy` uploads a remote preview and is not a local server.

Worker types come from `cloudflare.config.ts`. Run `pnpm types:workers` to refresh `.cloudflare/types/index.d.ts`. Development, builds, and tests also generate this file.

Keep local Worker secrets in an ignored `.dev.vars` file. Keep the existing `EMDASH_ENCRYPTION_KEY` with database backups if the database contains encrypted CMS settings.

## Optional HTTP tests

The test command skips HTTP checks unless a local server is specified:

```sh
EMDASH_RENDER_TEST_URL=http://localhost:4321 \
  EMDASH_PUBLIC_TEST_URL=http://localhost:4321 \
  EMDASH_NOT_FOUND_TEST_URL=http://localhost:4321 pnpm test
```

The HTTP checks expect the imported archive and accept only loopback targets.
