# blog.iamjkahn.com

Josh Kahn's personal blog, built with Astro, React, Tailwind CSS, and EmDash on Cloudflare Workers. D1 stores CMS content; R2 stores uploaded media.

## Development

Use the Node.js version in `.node-version` and the pnpm version in `package.json`'s `packageManager` field.

```sh
pnpm install
EMDASH_SITE_URL=http://localhost:4321 pnpm dev
```

Open `http://localhost:4321/_emdash/admin` for the CMS. Local development uses passkeys. The Astro adapter stores emulated D1 and R2 data under `.cloudflare/state/v3/`. It does not reuse `.wrangler/`. Keep the old state intact and restore an approved backup or site export into the new local runtime. The cf resource CLI has its own default state directory. Do not assume it points at the Astro runtime's data.

By default, dev checks the local database for pending core migrations without applying them. To initialize a fresh local database or upgrade an existing one, first stop any dev or preview processes. For existing data, back up the local database and media, and retain the encryption keys. Then allow migrations for one dev run:

```sh
EMDASH_MIGRATE_LOCAL=1 EMDASH_SITE_URL=http://localhost:4321 pnpm dev
```

Load the site to trigger migrations, then stop dev and restart without `EMDASH_MIGRATE_LOCAL`. The flag has no effect on builds or on the built Worker.

`pnpm build` uses disposable local bindings for prerendering and never opens the working local database. It writes the Worker to `.cloudflare/output/v1/` and the migration manifest to `.emdash/migrations.json`. `pnpm preview` runs that Worker locally against the same persisted D1 and R2 state as dev. It checks migrations without applying them, so initialize or upgrade the local database in dev first. Use a separate workspace to preview without sharing dev data. `cf previews deploy` uploads a remote preview and is not a local server.

Worker types come from `cloudflare.config.ts`. Run `pnpm types:workers` to refresh `.cloudflare/types/index.d.ts`. Development, builds, and tests also generate this file.

Posts, About, and Speaking are editable in EmDash and update without rebuilding. `_archive/content/` preserves the original Markdown and is not read at runtime. Historical images remain static assets in `public/`; keep those URLs available.

Keep local Worker secrets in an ignored `.dev.vars` file. Before the first cf deployment, verify that the Worker already has `CF_ACCESS_AUDIENCE` and `BLUESKY_APP_PASSWORD`. Do not upload their values with the build. If you use encrypted CMS settings, retain the existing `EMDASH_ENCRYPTION_KEY` with database backups. Local development can load the key from `.dev.vars`. Production keeps it as an optional Worker secret.

## Checks and deployment

```sh
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm run deploy --dry-run --no-provision
```

The test command skips HTTP checks unless a local server is specified:

```sh
EMDASH_RENDER_TEST_URL=http://localhost:4321 \
  EMDASH_PUBLIC_TEST_URL=http://localhost:4321 \
  EMDASH_NOT_FOUND_TEST_URL=http://localhost:4321 pnpm test
```

The HTTP checks expect the imported archive and accept only loopback targets.

Run the checks above before merging a pull request. The dry run validates the prebuilt Worker without credentials. `pnpm run deploy --no-provision` deploys that output without rebuilding. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` only for the steps that need Cloudflare access.

Pull requests run the checks, build the Worker, and validate it without Cloudflare credentials. Pushes alone do not trigger the workflow. Select **Run workflow** on `main` in `.github/workflows/deploy.yml` to release. Before deployment, the workflow reads the D1 UUID from the prebuilt Worker, checks `.emdash/migrations.json` against the installed EmDash migration identity, and runs a read-only production status check against that exact D1. It stops on pending or unknown migrations, a held migration lock, errors, or a target that does not exactly match the configured Cloudflare account and Worker D1 binding. The preflight and deploy steps receive Cloudflare credentials only while they run. The workflow never applies migrations or provisions resources; it deploys the checked Worker output without rebuilding. Do not use it for a release with pending migrations. Follow the procedure below to inspect and apply migrations separately.

### Release an EmDash upgrade with database migrations

The production Worker checks core migrations. If migrations are pending, requests that initialize the CMS return HTTP 503 instead of applying them. Do not set `EMDASH_MIGRATIONS_MODE` in the build environment or Worker bindings. The build fixes the production policy to `check` and allows migrations only in the disposable prerender database.

1. Read the generated `.emdash/UPGRADE.md` work order. The 1.7.1 upgrade adds `098_user_last_login`, `099_editorial_comments`, and `100_options_prefix_index`.
2. Build once in a clean release workspace with no local secret files. Use the public build variables from `.github/workflows/deploy.yml`. Keep `.cloudflare/output/v1/` and `.emdash/migrations.json` together. Run `pnpm run deploy --dry-run --no-provision` before making database changes.
3. Set the intended Cloudflare account ID and a token with D1 access. Read the `DB` binding's UUID from the Worker output because the EmDash CLI does not read `cloudflare.config.ts`. Inspect the account, database, and pending migration names with the read-only status command:

   ```sh
   D1_DATABASE_ID=$(node -p 'require("./.cloudflare/output/v1/workers/default/worker.config.json").env.DB.id')
   pnpm exec emdash migrate --manifest .emdash/migrations.json --status --d1 "$D1_DATABASE_ID"
   ```

4. Pause publishing and other CMS writes. Make a [restorable database backup](https://docs.emdashcms.com/guides/backups/), back up R2 media separately, and retain the encryption keys and current production Worker artifact. Review the target and backups before approving the migration.
5. Apply the reviewed manifest, then check that it matches the database. For non-interactive apply, pass `--expected-target-fingerprint` with the fingerprint from the reviewed status output.

   ```sh
   pnpm exec emdash migrate --manifest .emdash/migrations.json --d1 "$D1_DATABASE_ID"
   pnpm exec emdash migrate --manifest .emdash/migrations.json --check --d1 "$D1_DATABASE_ID"
   ```

6. If the check passes, run `pnpm run deploy --no-provision` from the same workspace without rebuilding. Check migrations again and verify public pages, admin sign-in, editing, media, and encrypted plugin settings if used. Then resume publishing.

### Roll back a release

If no migrations ran, redeploy the saved previous Worker artifact. For a tooling-only rollback to the pre-cf revision, use its Wrangler workflow and keep the same Worker, D1, R2, Access policies, and secrets. Leave local state in place.

If migrations ran, stop CMS writes and restore the matching pre-migration Worker artifact, D1 database, R2 media, and encryption keys before resuming traffic. Confirm the restore point first. Writes after the backup may be lost. Do not run migration `down()` functions or delete migration records.

## Admin access

Production uses Cloudflare Access as EmDash's login provider. The Access identity must match an existing EmDash account; automatic provisioning and role synchronization are disabled. Set the protected application's AUD tag as the runtime `CF_ACCESS_AUDIENCE` Worker secret.

Protect `/_emdash` and `/_emdash/*` with an owner-only Access policy. Allow public uploads through a more-specific Bypass application for `/_emdash/api/media/file/*`, not the broader media API. Access applications and policies are managed in Cloudflare, outside this repository.

## Illustration prompt

Create blog post featured illustrations with the prompt:

```
Create a wide, 2:1 editorial illustration for a personal technology blog.

- Light, hand-drawn colored pencil and graphite on warm, off-white paper.
- Whimsical, storybook-inspired imagery with subtle imperfections and natural pencil textures.
- Soft, muted colors and restrained shading.
- Simple compositions with generous negative space.
- Use visual metaphors to convey technical concepts rather than illustrating their literal implementation.
- Avoid text, labels, diagrams, dashboards, and overt technology iconography wherever possible.

The illustration should feel like a thoughtful sketch accompanying an editorial essay, not a piece of corporate marketing. Evocative rather than explanatory.

Here's the post excerpt: INSERT_EXCERPT
```
