# Deployment and recovery

PRs test, lint, format-check, build, and dry-run the prebuilt Worker without Cloudflare credentials. Pushes alone do not trigger the workflow. Dispatch [the workflow](../../.github/workflows/deploy.yml) on `main` to deploy. The preflight checks the D1 UUID from that build and stops on pending or unknown migrations, a held lock, an error, or a target mismatch. The workflow never applies migrations or provisions resources.

Scope `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to steps that need Cloudflare access. Before the first cf deployment, verify the existing Worker secrets `CF_ACCESS_AUDIENCE` and `BLUESKY_APP_PASSWORD`. Retain `EMDASH_ENCRYPTION_KEY` if the CMS uses encrypted settings. Do not upload secret values with the build.

## Release an EmDash upgrade with database migrations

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

## Roll back a release

If no migrations ran, redeploy the saved previous Worker artifact. For a tooling-only rollback to the pre-cf revision, use its Wrangler workflow and keep the same Worker, D1, R2, Access policies, and secrets. Leave local state in place.

If migrations ran, stop CMS writes and restore the matching pre-migration Worker artifact, D1 database, R2 media, and encryption keys before resuming traffic. Confirm the restore point first. Writes after the backup may be lost. Do not run migration `down()` functions or delete migration records.

## Admin access

Production uses Cloudflare Access as EmDash's login provider. The Access identity must match an existing EmDash account; automatic provisioning and role synchronization are disabled. Set the protected application's AUD tag as the runtime `CF_ACCESS_AUDIENCE` Worker secret.

Protect `/_emdash` and `/_emdash/*` with an owner-only Access policy. Allow public uploads through a more-specific Bypass application for `/_emdash/api/media/file/*`, not the broader media API. Access applications and policies are managed in Cloudflare, outside this repository.
