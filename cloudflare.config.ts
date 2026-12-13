import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
  worker: {
    name: "iamjkahn-blog",
    compatibilityDate: "2026-11-01",
    workersDev: false,
    observability: {
      enabled: true,
    },
    domains: ["blog.iamjkahn.com"],
    env: {
      SITE_URL: bindings.text("https://blog.iamjkahn.com"),
      PUBLIC_BLUESKY_HANDLE: bindings.text("iamjkahn.com"),
      CDN: bindings.text("cloudflare"),
      CF_ACCESS_AUDIENCE: bindings.secret(),
      BLUESKY_APP_PASSWORD: bindings.secret(),
      // Let local development load the key without making it required on deploy.
      ...(mode === "development" && {
        EMDASH_ENCRYPTION_KEY: bindings.secret(),
      }),
      ASSETS: bindings.assets(),
      IMAGES: bindings.images({ dev: { remote: false } }),
      SESSION: bindings.kv({
        id: "88b2b38fbfb1435c8ef5240c35e8db84",
        dev: { remote: false },
      }),
      DB: bindings.d1({
        id: "1f4a3f2d-602d-4816-bc60-add015ddc7f4",
        name: "iamjkahn-cms",
        dev: { remote: false },
      }),
      MEDIA: bindings.r2({
        name: "iamjkahn-media",
        dev: { remote: false },
      }),
    },
  },
}));
