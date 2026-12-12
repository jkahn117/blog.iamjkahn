# blog.iamjkahn.com

This is my personal blog about technology and the work I do. Astro renders the site, and I write and publish in EmDash. Cloudflare Workers runs the site, D1 stores the CMS content, and R2 stores uploaded images. Cloudflare Access protects the production editor.

## Run it locally

Use the Node version in `.node-version` and the pnpm version in `package.json`.

```sh
pnpm install
EMDASH_SITE_URL=http://localhost:4321 pnpm dev
```

Open http://localhost:4321 for the site or http://localhost:4321/_emdash/admin for the editor. Local dev has its own database and media. If you're starting fresh or moving from Wrangler and see an empty blog, see [local development](docs/agents/development.md).

## Make a change

I edit posts, About, and Speaking in EmDash. Those edits don't need a code release. The site code lives in `src/`; the original Markdown in `_archive/content/` is an archive, not a second source of posts.

For code changes, run `pnpm test`, `pnpm lint`, and `pnpm format:check`. PRs also build and validate the Worker. Production deploys are manual from `main`, and deployment stops if the database needs migrations. See the [release runbook](docs/agents/deployment.md) or the [featured illustration prompt](docs/illustrations.md).
