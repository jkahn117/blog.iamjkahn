import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { lexicons } from "@atproto/api";
import type { AppBskyEmbedExternal } from "@atproto/api";
import { TID } from "@atproto/common-web";
import {
  validateBlockResponse,
  validateBlocks,
} from "@emdash-cms/blocks/server";
import type { BlockResponse, ButtonElement } from "@emdash-cms/blocks/server";
import {
  ContentRepository,
  MediaRepository,
  OptionsRepository,
  UserRepository,
} from "emdash";
import type { Storage } from "emdash";
import { createDialect } from "emdash/db/sqlite";

import type { Post } from "../emdash-env.ts";
import {
  ACCOUNT_KEY,
  BOUNDARY_KEY,
  CREATE_URL,
  GET_URL,
  readDelivery,
  SESSION_URL,
} from "../src/plugins/bluesky-share/delivery.ts";
import type { Delivery } from "../src/plugins/bluesky-share/delivery.ts";
import { UPLOAD_URL } from "../src/plugins/bluesky-share/image.ts";
import { createPlugin } from "../src/plugins/bluesky-share/index.ts";
import { announcement } from "../src/plugins/bluesky-share/post.ts";

// @emdash-cms/plugin-test 0.2.12 imports cloudflare:test and only accepts a
// sandbox bundle in Vitest/workerd. This small native integration uses its
// installed production runtime/route/deferred boundaries instead. No fake CMS.
// Supply only Astro virtual modules; unknown virtual APIs must still fail.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const modules = {
      "cloudflare:workers":
        "export const env = new Proxy(process.env, { get(target, key) { return key === 'IMAGES' ? globalThis[Symbol.for('bluesky-test-images')] : target[key]; } });",
      "virtual:emdash/build": "export const devServer = false;",
      "virtual:emdash/config": "export default {};",
      "virtual:emdash/wait-until": "export const waitUntil = undefined;",
      "virtual:emdash/env": "export const env = undefined;",
      "virtual:emdash/object-cache":
        "export const createObjectCacheBackend = null;",
    };
    const module = Object.entries(modules).find(([key]) => key === specifier);
    if (module) {
      return {
        url: `data:text/javascript,${encodeURIComponent(module[1])}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    // Vite normally supplies this object. Keep production semantics and leave
    // the installed runtime code, publication and storage implementations intact.
    if (
      url.includes("/emdash/dist/") &&
      url.endsWith(".mjs") &&
      result.source
    ) {
      const source =
        typeof result.source === "string"
          ? result.source
          : new TextDecoder().decode(result.source);
      return {
        ...result,
        source: `import.meta.env = { DEV: false, PROD: true, BASE_URL: "/" };\n${source}`,
      };
    }
    return result;
  },
});
const {
  EmDashRuntime,
  dispatchPluginApiRequest,
  handlePluginSettingsUpdate,
  waitForDeferredTasks,
} = await import("emdash/internal/plugin-test-runtime");
const plugin = createPlugin();
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const OTHER_DID = "did:plc:zyxwvutsrqponmlkjihgfedc";
const PASSWORD = "fixture-only-app-password";
const TOKEN = "fixture-only-access-token";

type LookupUrl = `${typeof GET_URL}?${string}`;
type BlueskyRequests = {
  upload: { url: typeof UPLOAD_URL; body: { bytes: Array<number> } };
  session: {
    url: typeof SESSION_URL;
    body: { identifier: string; password: string };
  };
  create: {
    url: typeof CREATE_URL;
    body: { repo: string; rkey: string; record: unknown };
  };
  get: { url: LookupUrl; body: { repo: string; rkey: string } };
};
type CapturedRequest<T extends keyof BlueskyRequests> = BlueskyRequests[T] & {
  headers: Headers;
};
type ObservedRequest = CapturedRequest<keyof BlueskyRequests>;
type NetworkReply<T extends keyof BlueskyRequests> = (
  request: CapturedRequest<T>,
) => Response | Promise<Response>;
type TransformCall = {
  bytes: Uint8Array;
  transform: ImageTransform;
  output: ImageOutputOptions;
};
type TransformReply = (call: TransformCall) => Response | Promise<Response>;
type FixtureFields = Partial<
  Pick<
    Post,
    | "title"
    | "excerpt"
    | "legacy_route"
    | "redirect_link"
    | "legacy_published_at"
    | "featured_image"
  >
>;
type FixtureSettings = {
  enabled?: boolean;
  identifier?: string;
  appPassword?: string;
};

const imagesKey = Symbol.for("bluesky-test-images");
type ImageBinding = Pick<Env["IMAGES"], "input">;
const fixtureGlobals: typeof globalThis & { [imagesKey]?: ImageBinding } =
  globalThis;

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLookupUrl(url: string): url is LookupUrl {
  return url.startsWith(`${GET_URL}?`);
}

function isSessionBody(
  value: unknown,
): value is BlueskyRequests["session"]["body"] {
  return (
    isObject(value) &&
    "identifier" in value &&
    typeof value.identifier === "string" &&
    "password" in value &&
    typeof value.password === "string"
  );
}

function isLookupBody(value: unknown): value is BlueskyRequests["get"]["body"] {
  return (
    isObject(value) &&
    "repo" in value &&
    typeof value.repo === "string" &&
    "rkey" in value &&
    typeof value.rkey === "string"
  );
}

function isCreateBody(
  value: unknown,
): value is BlueskyRequests["create"]["body"] {
  return isLookupBody(value) && "record" in value;
}

function assertBlockResponse(value: unknown): asserts value is BlockResponse {
  const validation = validateBlockResponse(value, {});
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
}

async function readBlockResponse(response: Response) {
  const body: unknown = await response.json();
  assert.ok(isObject(body) && "data" in body);
  assertBlockResponse(body.data);
  return { ...body, data: body.data };
}

function assertButton(value: unknown): asserts value is ButtonElement {
  assert.ok(isObject(value) && "type" in value && value.type === "button");
  const validation = validateBlocks(
    [{ type: "actions", elements: [value] }],
    {},
  );
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
}

// Stored thumbnails are wire values, not the SDK's BlobRef instances.
type ExternalEmbed = {
  $type: string;
  external: Pick<
    AppBskyEmbedExternal.External,
    "uri" | "title" | "description"
  > & {
    thumb?: unknown;
  };
};

function assertExternalEmbed(value: unknown): asserts value is ExternalEmbed {
  assert.ok(
    isObject(value) &&
      "$type" in value &&
      typeof value.$type === "string" &&
      "external" in value,
  );
  const external = value.external;
  assert.ok(
    isObject(external) &&
      "uri" in external &&
      typeof external.uri === "string" &&
      "title" in external &&
      typeof external.title === "string" &&
      "description" in external &&
      typeof external.description === "string",
  );
}

function makeAnnouncement(title: string, excerpt?: string) {
  const publishedAt = "2026-11-15T12:00:00Z";
  return announcement(
    { id: "fixture", slug: "fixture", publishedAt, data: { title, excerpt } },
    publishedAt,
  );
}

function defaultTransformReply(): Response {
  return new Response(new Uint8Array([255, 216, 255, 217]), {
    headers: { "Content-Type": "image/jpeg" },
  });
}

function defaultUploadReply({ body }: CapturedRequest<"upload">): Response {
  return Response.json({
    blob: {
      $type: "blob",
      ref: {
        $link: "bafkreigh2akiscaildc6hmowxznwvwg4cebrq54x3uorbs4mvd5zdsz2cm",
      },
      mimeType: "image/jpeg",
      size: body.bytes.length,
    },
  });
}

function defaultCreateReply({ body }: CapturedRequest<"create">): Response {
  return Response.json({
    uri: `at://${body.repo}/app.bsky.feed.post/${body.rkey}`,
    cid: "fixture-cid",
  });
}

function defaultGetReply(): Response {
  return Response.json({ error: "RecordNotFound" }, { status: 400 });
}

async function nativeHost() {
  const dir = await mkdtemp(join(tmpdir(), "bluesky-native-"));
  const priorKey = process.env.EMDASH_ENCRYPTION_KEY;
  process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;
  const priorHandle = process.env.PUBLIC_BLUESKY_HANDLE;
  const priorPassword = process.env.BLUESKY_APP_PASSWORD;
  process.env.PUBLIC_BLUESKY_HANDLE = "fixture.bsky.social";
  process.env.BLUESKY_APP_PASSWORD = PASSWORD;
  const requests: Array<ObservedRequest> = [];
  const logs: Array<Array<unknown>> = [];
  const images = new Map<string, Uint8Array>();
  const transforms: Array<TransformCall> = [];
  let transformReply: TransformReply = defaultTransformReply;
  const priorImages = fixtureGlobals[imagesKey];
  const imageBinding: ImageBinding = {
    input(stream: ReadableStream<Uint8Array>) {
      let transform: ImageTransform = {};
      const handle: ImageTransformer = {
        transform(options) {
          transform = options;
          return handle;
        },
        draw() {
          throw new Error("Unexpected image overlay");
        },
        async output(options) {
          const bytes = new Uint8Array(
            await new Response(stream).arrayBuffer(),
          );
          const call = { bytes, transform, output: options };
          transforms.push(call);
          const response = await transformReply(call);
          return {
            response: () => response,
            contentType: () => response.headers.get("Content-Type") ?? "",
            image: () => {
              throw new Error("Unexpected raw image access");
            },
          };
        },
      };
      return handle;
    },
  };
  fixtureGlobals[imagesKey] = imageBinding;
  let uploadReply: NetworkReply<"upload"> = defaultUploadReply;
  let sessionDid = DID;
  let sessionReply: NetworkReply<"session"> = () =>
    Response.json({ did: sessionDid, accessJwt: TOKEN });
  let createReply: NetworkReply<"create"> = defaultCreateReply;
  let getReply: NetworkReply<"get"> = defaultGetReply;
  const originalFetch = globalThis.fetch;
  const captureLog = (...args: Array<unknown>) => {
    logs.push(args);
  };
  const errorMock = mock.method(globalThis.console, "error", captureLog);
  const warnMock = mock.method(globalThis.console, "warn", captureLog);
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    // The native HTTP bridge performs production DoH SSRF checks before fetch.
    if (
      url.origin === "https://cloudflare-dns.com" &&
      url.pathname === "/dns-query" &&
      url.searchParams.get("name") === "bsky.social"
    ) {
      assert.equal(request.headers.has("Authorization"), false);
      return Response.json({
        Status: 0,
        Answer: [{ type: 1, data: "93.184.216.34" }],
      });
    }
    const { url: requestUrl, headers } = request;
    if (requestUrl === UPLOAD_URL) {
      const captured: CapturedRequest<"upload"> = {
        url: requestUrl,
        body: { bytes: [...new Uint8Array(await request.arrayBuffer())] },
        headers,
      };
      requests.push(captured);
      return uploadReply(captured);
    }
    if (requestUrl === SESSION_URL) {
      const body: unknown = await request.json();
      assert.ok(isSessionBody(body), "Expected a Bluesky session request");
      const captured: CapturedRequest<"session"> = {
        url: requestUrl,
        body,
        headers,
      };
      requests.push(captured);
      return sessionReply(captured);
    }
    if (requestUrl === CREATE_URL) {
      const body: unknown = await request.json();
      assert.ok(isCreateBody(body), "Expected a Bluesky create request");
      const captured: CapturedRequest<"create"> = {
        url: requestUrl,
        body,
        headers,
      };
      requests.push(captured);
      return createReply(captured);
    }
    if (isLookupUrl(requestUrl)) {
      assert.equal(request.method, "GET");
      const body = Object.fromEntries(url.searchParams);
      assert.ok(isLookupBody(body), "Expected a Bluesky lookup request");
      const captured: CapturedRequest<"get"> = {
        url: requestUrl,
        body,
        headers,
      };
      requests.push(captured);
      return getReply(captured);
    }
    throw new Error("Unexpected outbound request blocked by test");
  };
  const deps = {
    config: {
      storage: { entrypoint: `fixture-${crypto.randomUUID()}`, config: {} },
      database: {
        entrypoint: `fixture-${crypto.randomUUID()}`,
        type: "sqlite" as const,
        config: { url: join(dir, "cms.sqlite") },
      },
    },
    plugins: [] as Array<ReturnType<typeof createPlugin>>,
    createDialect,
    createStorage: (): Storage => ({
      async download(key) {
        const bytes = images.get(key);
        if (!bytes) {
          throw new Error("Missing fixture image");
        }
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          contentType: "image/jpeg",
          size: bytes.length,
        };
      },
      async upload() {
        throw new Error("Unused storage operation");
      },
      async delete() {
        throw new Error("Unused storage operation");
      },
      async exists(key) {
        return images.has(key);
      },
      async list() {
        throw new Error("Unused storage operation");
      },
      async getSignedUploadUrl() {
        throw new Error("Unused storage operation");
      },
      getPublicUrl() {
        throw new Error("Unused storage operation");
      },
    }),
    createScheduler: null,
    createSandboxRunner: null,
    sandboxEnabled: false,
    sandboxedPluginEntries: [],
    siteInfo: { url: "https://blog.iamjkahn.com", locale: "en" },
  };
  let currentTime = new Date();
  const timedDeps = { ...deps, now: () => currentTime };
  let runtime = await EmDashRuntime.create(timedDeps);
  for (const slug of ["posts", "pages"]) {
    await runtime.schemaRegistry.createCollection({
      slug,
      label: slug,
      supports: ["revisions"],
      editLocking: false,
    });
    for (const field of [
      "title",
      "excerpt",
      "legacy_route",
      "redirect_link",
      "legacy_published_at",
    ]) {
      await runtime.schemaRegistry.createField(slug, {
        slug: field,
        label: field,
        type: "text",
      });
    }
    await runtime.schemaRegistry.createField(slug, {
      slug: "featured_image",
      label: "Featured image",
      type: "image",
    });
  }
  const admin = await new UserRepository(runtime.db).create({
    email: "admin@example.test",
    role: "admin",
  });
  const subscriber = await new UserRepository(runtime.db).create({
    email: "subscriber@example.test",
    role: "subscriber",
  });
  async function fixture(
    data: FixtureFields = {},
    options: {
      collection?: string;
      status?: string;
      publishedAt?: string;
    } = {},
  ) {
    const input: Parameters<ContentRepository["create"]>[0] = {
      type: options.collection ?? "posts",
      slug: `fixture-${crypto.randomUUID()}`,
      status: options.status ?? "draft",
      data: { title: "Fixture post", excerpt: "A fixture excerpt", ...data },
    };
    if (options.publishedAt) {
      input.publishedAt = options.publishedAt;
    }
    return new ContentRepository(runtime.db).create(input);
  }
  async function restart() {
    await waitForDeferredTasks();
    await runtime.shutdown();
    runtime = await EmDashRuntime.create({
      ...timedDeps,
      plugins: deps.plugins,
    });
  }
  return {
    get runtime() {
      return runtime;
    },
    requests,
    logs,
    transforms,
    set transformReply(value: typeof transformReply) {
      transformReply = value;
    },
    set imagesAvailable(value: boolean) {
      fixtureGlobals[imagesKey] = value ? imageBinding : undefined;
    },
    async image(
      bytes = new Uint8Array([255, 216, 255, 217]),
      mimeType = "image/jpeg",
    ) {
      const key = `fixture-${crypto.randomUUID()}`;
      images.set(key, bytes);
      return new MediaRepository(runtime.db).create({
        filename: "featured.jpeg",
        storageKey: key,
        mimeType,
        size: bytes.length,
        status: "ready",
      });
    },
    set uploadReply(value: NetworkReply<"upload">) {
      uploadReply = value;
    },
    admin,
    subscriber,
    fixture,
    set time(value: Date) {
      currentTime = value;
    },
    set did(value: string) {
      sessionDid = value;
    },
    set createReply(value: NetworkReply<"create">) {
      createReply = value;
    },
    set sessionReply(value: NetworkReply<"session">) {
      sessionReply = value;
    },
    set getReply(value: NetworkReply<"get">) {
      getReply = value;
    },
    async start() {
      deps.plugins = [plugin];
      await restart();
    },
    restart,
    async settings(values: FixtureSettings = {}) {
      const result = await handlePluginSettingsUpdate(
        runtime.db,
        plugin.id,
        plugin.admin.settingsSchema!,
        {
          enabled: true,
          ...values,
        },
      );
      assert.equal(result.success, true, JSON.stringify(result));
      return result;
    },
    async publish(id: string, collection = "posts") {
      const result = await runtime.handleContentPublish(collection, id);
      assert.equal(result.success, true, JSON.stringify(result));
      await waitForDeferredTasks();
      return result;
    },
    async record(id: string): Promise<Delivery | null> {
      const row = await runtime.db
        .selectFrom("_plugin_storage")
        .select("data")
        .where("plugin_id", "=", plugin.id)
        .where("collection", "=", "deliveries")
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) {
        return null;
      }
      return readDelivery(JSON.parse(row.data));
    },
    async boundary() {
      return new OptionsRepository(runtime.db).get(
        `plugin:${plugin.id}:${BOUNDARY_KEY}`,
      );
    },
    async route(
      options: {
        user?: typeof admin;
        csrf?: boolean;
        method?: string;
        input?: unknown;
      } = {},
    ) {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (options.csrf) {
        headers.set("X-EmDash-Request", "1");
      }
      const init: RequestInit = { method: options.method ?? "POST", headers };
      if (init.method !== "GET") {
        init.body = JSON.stringify(
          options.input ?? { type: "page_load", page: "/status" },
        );
      }
      return dispatchPluginApiRequest({
        runtime,
        pluginId: plugin.id,
        path: "/admin",
        user: options.user,
        request: new Request(
          "https://blog.iamjkahn.com/_emdash/api/plugins/bluesky-share/admin",
          init,
        ),
      });
    },
    async dispose() {
      await waitForDeferredTasks();
      await runtime.shutdown();
      await runtime.db.destroy();
      fixtureGlobals[imagesKey] = priorImages;
      globalThis.fetch = originalFetch;
      errorMock.mock.restore();
      warnMock.mock.restore();
      if (priorKey === undefined) {
        Reflect.deleteProperty(process.env, "EMDASH_ENCRYPTION_KEY");
      } else {
        process.env.EMDASH_ENCRYPTION_KEY = priorKey;
      }
      if (priorHandle === undefined) {
        Reflect.deleteProperty(process.env, "PUBLIC_BLUESKY_HANDLE");
      } else {
        process.env.PUBLIC_BLUESKY_HANDLE = priorHandle;
      }
      if (priorPassword === undefined) {
        Reflect.deleteProperty(process.env, "BLUESKY_APP_PASSWORD");
      } else {
        process.env.BLUESKY_APP_PASSWORD = priorPassword;
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

void test("real native publication persists a shared announcement and authenticates its admin route", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const record = await host.record(post.id);
  assert.equal(
    record?.status,
    "shared",
    JSON.stringify({ record, logs: host.logs }),
  );
  assert.equal(host.requests.length, 2);
  assert.equal((await host.route()).status, 401);
  const response = await host.route({ user: host.admin, csrf: true });
  assert.equal(response.status, 200);
  const body = await readBlockResponse(response);
  assert.match(JSON.stringify(body), /View post/);
});

void test("native admin finds and recovers older unresolved announcements beyond the newest unfiltered page", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  for (let i = 0; i < 27; i++) {
    const post = await host.fixture({ title: `Older unresolved ${i}` });
    await host.publish(post.id);
  }
  await host.settings();
  for (let i = 0; i < 25; i++) {
    const post = await host.fixture({ title: `Newer shared ${i}` });
    await host.publish(post.id);
  }
  const history = {
    type: "block_action",
    action_id: "history",
    value: { unresolved: true },
  };
  assert.equal((await host.route({ input: history })).status, 401);
  assert.equal(
    (await host.route({ user: host.subscriber, csrf: true, input: history }))
      .status,
    403,
  );
  assert.equal(
    (await host.route({ user: host.admin, input: history })).status,
    403,
  );

  async function page(action?: ButtonElement) {
    const options: NonNullable<Parameters<typeof host.route>[0]> = {
      user: host.admin,
      csrf: true,
    };
    if (action) {
      options.input = {
        type: "block_action",
        action_id: action.action_id,
        value: action.value,
      };
    }
    const response = await host.route(options);
    assert.equal(response.status, 200);
    const { data: body } = await readBlockResponse(response);
    for (const secret of [PASSWORD, TOKEN]) {
      assert.equal(JSON.stringify(body).includes(secret), false);
    }
    const table = body.blocks.find((block) => block.type === "table");
    assert.ok(table?.type === "table");
    const buttons = body.blocks
      .flatMap((block) => (block.type === "actions" ? block.elements : []))
      .filter((element): element is ButtonElement => element.type === "button");
    return { rows: table.rows, buttons };
  }
  const first = await page();
  assert.equal(first.rows.length, 25);
  assert.ok(first.rows.every((row) => row.status === "shared"));
  const unresolved = await page(
    first.buttons.find((button) => button.label === "Unresolved"),
  );
  assert.equal(unresolved.rows.length, 25);
  assert.ok(unresolved.rows.every((row) => row.status === "skipped"));
  const older = await page(
    unresolved.buttons.find((button) => button.label === "Older"),
  );
  assert.equal(older.rows.length, 2);
  const send = older.rows[0].link;
  assertButton(send);
  assert.ok(isObject(send.value) && "sourceId" in send.value);
  const { sourceId } = send.value;
  assert.ok(typeof sourceId === "string");
  const before = await host.record(sourceId);
  const recovered = await page(send);
  assert.equal(recovered.rows.length, 1);
  assert.ok(recovered.rows.every((row) => row.title !== older.rows[0].title));
  assert.equal((await host.record(sourceId))?.status, "shared");
  assert.equal((await host.record(sourceId))?.rkey, before?.rkey);
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    26,
  );

  let full = await page(
    recovered.buttons.find((button) => button.label === "Full history"),
  );
  const rows = [...full.rows];
  while (full.buttons.some((button) => button.label === "Older")) {
    full = await page(full.buttons.find((button) => button.label === "Older"));
    rows.push(...full.rows);
  }
  assert.equal(rows.length, 52);
  assert.equal(new Set(rows.map((row) => row.title)).size, 52);
  const shared = rows.find((row) => row.title === older.rows[0].title);
  assert.ok(shared);
  assert.equal(shared.status, "shared");
  assert.ok(isObject(shared.link) && "type" in shared.link);
  assert.equal(shared.link.type, "link");
});

void test("drafts, previews, excluded collections and editorial changes never create repeat announcements", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const created = await host.runtime.handleContentCreate("posts", {
    slug: "new-post",
    data: { title: "Draft title" },
    status: "draft",
  });
  assert.ok(created.success && created.data);
  const id = created.data.item.id;
  assert.equal(
    (
      await host.runtime.handleContentUpdate("posts", id, {
        data: { title: "Updated draft" },
      })
    ).success,
    true,
  );
  await host.runtime.handleContentGet("posts", id);
  await waitForDeferredTasks();
  assert.equal(await host.record(id), null);
  assert.equal(host.requests.length, 0);
  const page = await host.fixture({}, { collection: "pages" });
  await host.publish(page.id, "pages");
  assert.equal(await host.record(page.id), null);
  await host.publish(id);
  const original = await host.record(id);
  assert.equal(original?.status, "shared");
  const item = await new ContentRepository(host.runtime.db).findById(
    "posts",
    id,
  );
  assert.ok(item?.publishedAt);
  const publishedAt = item.publishedAt;
  assert.equal(
    (
      await host.runtime.handleContentUpdate("posts", id, {
        data: { title: "Revised article" },
        slug: "renamed-post",
      })
    ).success,
    true,
  );
  await host.publish(id);
  assert.equal(
    (await host.runtime.handleContentUnpublish("posts", id)).success,
    true,
  );
  assert.equal(
    (await new ContentRepository(host.runtime.db).findById("posts", id))
      ?.publishedAt,
    publishedAt,
  );
  await host.publish(id);
  await host.restart();
  await host.publish(id);
  assert.equal(
    (await host.runtime.handleContentDelete("posts", id)).success,
    true,
  );
  await waitForDeferredTasks();
  assert.deepEqual(await host.record(id), original);
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
});

void test("the enablement snapshot excludes old published identities, including unpublished and date-edited history", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  const old = await host.fixture(
    {},
    { status: "published", publishedAt: "2020-02-03T00:00:00.000Z" },
  );
  const unpublished = await host.fixture(
    {},
    { status: "draft", publishedAt: "2021-01-01T00:00:00.000Z" },
  );
  const futureDated = await host.fixture(
    {},
    { status: "published", publishedAt: "2090-01-01T00:00:00.000Z" },
  );
  const oldDraft = await host.fixture();
  await host.start();
  await host.settings();
  const boundary = await host.boundary();
  assert.ok(boundary);
  assert.equal(
    (
      await host.runtime.handleContentUpdate("posts", old.id, {
        publishedAt: "2091-01-01T00:00:00.000Z",
        slug: "changed-history",
      })
    ).success,
    true,
  );
  for (const item of [old, unpublished, futureDated]) {
    await host.publish(item.id);
  }
  assert.equal(host.requests.length, 0);
  await host.runtime.setPluginStatus(plugin.id, "inactive");
  await host.runtime.setPluginStatus(plugin.id, "active");
  await host.restart();
  assert.deepEqual(await host.boundary(), boundary);
  await host.publish(oldDraft.id);
  assert.equal((await host.record(oldDraft.id))?.status, "shared");
  const imported = await host.fixture(
    { legacy_published_at: "2007-11-01T00:48:36.000Z" },
    { publishedAt: "2007-11-01T00:48:36.000Z" },
  );
  await host.publish(imported.id);
  assert.equal(await host.record(imported.id), null);
  for (const item of [old, unpublished, futureDated]) {
    assert.equal(await host.record(item.id), null);
  }
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
});

void test("a migrated draft is announced on first publication despite its old legacy date", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  const post = await host.fixture({
    legacy_published_at: "2026-09-28T05:00:00.000Z",
  });
  await host.start();
  await host.settings();
  const draft = await host.runtime.handleContentGet("posts", post.id);
  assert.ok(draft.success);
  assert.equal(draft.data.item.publishedAt, null);

  await host.publish(post.id);
  const delivery = await host.record(post.id);
  assert.equal(delivery?.status, "shared");
  const published = await host.runtime.handleContentGet("posts", post.id);
  assert.ok(published.success);
  assert.equal(delivery?.publishedAt, published.data.item.publishedAt);
  assert.notEqual(delivery?.publishedAt, "2026-09-28T05:00:00.000Z");

  await host.publish(post.id);
  assert.deepEqual(await host.record(post.id), delivery);
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    1,
  );
});

void test("scheduled content is announced only by the native due-publication action", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  const scheduledAt = new Date(Date.now() + 60_000).toISOString();
  assert.equal(
    (await host.runtime.handleContentSchedule("posts", post.id, scheduledAt))
      .success,
    true,
  );
  await waitForDeferredTasks();
  assert.equal(await host.record(post.id), null);
  assert.deepEqual(host.requests, []);
  host.time = new Date(Date.parse(scheduledAt) + 1000);
  const result = await host.runtime.runScheduledTasksWithStats();
  await waitForDeferredTasks();
  assert.equal(
    result.published.some((item) => item.id === post.id),
    true,
  );
  assert.equal((await host.record(post.id))?.status, "shared");
});

void test("announcements reuse native and preserved legacy URLs, external destinations and bounded Unicode text", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const cases = [
    { data: {}, destination: null },
    {
      data: { legacy_route: "2020/02/fixture-post" },
      destination: "https://blog.iamjkahn.com/posts/2020/02/fixture-post",
    },
    {
      data: {
        redirect_link: "https://example.com/story?x=1",
        title: "Café 🧑🏽‍💻 日本語",
      },
      destination: "https://example.com/story?x=1",
    },
    {
      data: { title: "🧑🏽‍💻é日本語".repeat(400), excerpt: "An excerpt 🧑🏽‍💻" },
      destination: null,
    },
  ];
  for (const { data, destination } of cases) {
    const post = await host.fixture(data);
    await host.publish(post.id);
    const delivery = await host.record(post.id);
    assert.equal(delivery?.status, "shared");
    assert.ok(delivery?.payload);
    const outgoing = host.requests.at(-1)!;
    assert.equal(outgoing.url, CREATE_URL);
    assert.equal(outgoing.headers.get("Authorization"), `Bearer ${TOKEN}`);
    assert.deepEqual(outgoing.body.record, delivery.payload);
    assert.equal(outgoing.body.rkey, delivery.rkey);
    assert.equal(TID.is(delivery.rkey), true);
    const payload = delivery.payload;
    lexicons.assertValidRecord("app.bsky.feed.post", payload);
    assert.equal("facets" in payload ? payload.facets : undefined, undefined);
    assert.equal(payload.text, data.excerpt ?? "A fixture excerpt");
    assert.equal(payload.text.includes("https://"), false);
    const { embed } = payload;
    assertExternalEmbed(embed);
    const url = embed.external.uri;
    assert.equal(embed.external.thumb, undefined);
    if (destination) {
      assert.equal(url, destination);
    } else {
      assert.match(
        String(url),
        /^https:\/\/blog\.iamjkahn\.com\/posts\/\d{4}\/\d{2}\/fixture-/,
      );
    }
    assert.equal(embed.$type, "app.bsky.embed.external");
    assert.equal(embed.external.uri, url);
    assert.equal(
      embed.external.description,
      data.excerpt ?? "A fixture excerpt",
    );
  }
});

void test("announcement text uses the excerpt, falls back to the title and truncates at sentence or word boundaries", () => {
  const short = makeAnnouncement("A title", "  An excerpt  ");
  assert.equal(short.text, "An excerpt");
  assertExternalEmbed(short.embed);
  assert.equal(short.embed.external.title, "A title");
  assert.equal(makeAnnouncement(" A title ").text, "A title");
  assert.equal(makeAnnouncement("A title", "  ").text, "A title");
  assert.equal(
    makeAnnouncement("A title", "x".repeat(300)).text,
    "x".repeat(300),
  );
  assert.equal(
    makeAnnouncement(
      "A title",
      "First sentence. Second sentence! " + "word ".repeat(100),
    ).text,
    "First sentence. Second sentence!",
  );
  assert.equal(
    makeAnnouncement(
      "A title",
      "word ".repeat(59) + "unfinishedword ".repeat(10),
    ).text,
    "word ".repeat(59).trimEnd() + "…",
  );
  assert.equal(
    makeAnnouncement("A title", "x".repeat(301)).text,
    "x".repeat(299) + "…",
  );
  for (const record of [
    makeAnnouncement("A title", "🧑🏽‍💻é日本語".repeat(400)),
    makeAnnouncement("🧑🏽‍💻".repeat(400)),
    makeAnnouncement("A title", ("a" + "\u0301".repeat(30)).repeat(400)),
  ]) {
    lexicons.assertValidRecord("app.bsky.feed.post", record);
    assert.ok(
      [
        ...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(
          record.text,
        ),
      ].length <= 300,
    );
    assert.ok(new TextEncoder().encode(record.text).length <= 3000);
  }
  assert.ok(
    makeAnnouncement("A title", "A long excerpt ".repeat(100)).text.endsWith(
      "…",
    ),
  );
});

void test("only the selected featured image is uploaded and frozen before creating a post", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const bytes = new Uint8Array([255, 216, 255, 217]);
  const image = await host.image(bytes);
  const post = await host.fixture({
    featured_image: {
      id: image.id,
      src: "https://untrusted.example/avatar.jpeg",
    },
  });
  host.createReply = async ({ body }) => {
    assert.deepEqual((await host.record(post.id))?.payload, body.record);
    throw new Error("Lost create response");
  };
  await host.publish(post.id);
  const original = await host.record(post.id);
  assert.equal(
    original?.status,
    "uncertain",
    JSON.stringify({ original, requests: host.requests, logs: host.logs }),
  );
  const upload = host.requests.find((request) => request.url === UPLOAD_URL);
  assert.ok(upload);
  assert.deepEqual(upload.body.bytes, [...bytes]);
  assert.deepEqual(host.transforms, []);
  assert.equal(upload.headers.get("Authorization"), `Bearer ${TOKEN}`);
  assert.equal(upload.headers.get("Content-Type"), "image/jpeg");
  const embed = original?.payload?.embed;
  assertExternalEmbed(embed);
  assert.ok(embed.external.thumb);
  // An uncertain retry reconciles the identical thumbnail without uploading again.
  await host.restart();
  host.getReply = () =>
    Response.json({
      uri: `at://${DID}/app.bsky.feed.post/${original.rkey}`,
      value: original.payload,
    });
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: post.id },
  });
  assert.equal((await host.record(post.id))?.status, "shared");
  assert.deepEqual((await host.record(post.id))?.payload, original?.payload);
  assert.equal(
    host.requests.filter((request) => request.url === UPLOAD_URL).length,
    1,
  );
});

void test("large featured images and other formats are transformed before upload", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  for (const [mimeType, size] of [
    ["image/jpeg", 1_000_001],
    ["image/webp", 10],
  ] as const) {
    const bytes = new Uint8Array(size).fill(42);
    const image = await host.image(bytes, mimeType);
    const post = await host.fixture({ featured_image: { id: image.id } });
    await host.publish(post.id);
    assert.equal((await host.record(post.id))?.status, "shared");
    const call = host.transforms.at(-1)!;
    assert.deepEqual(call.bytes, bytes);
    assert.deepEqual(call.transform, {
      width: 1200,
      height: 1200,
      fit: "scale-down",
    });
    assert.deepEqual(call.output, {
      format: "image/jpeg",
      quality: 80,
      anim: false,
      background: "#ffffff",
    });
    const upload = host.requests.findLast(
      (request) => request.url === UPLOAD_URL,
    );
    assert.ok(upload);
    assert.equal(upload.headers.get("Content-Type"), "image/jpeg");
    assert.deepEqual(upload.body.bytes, [255, 216, 255, 217]);
  }
});

void test("an oversized transform is cancelled and retried once from the original", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  let cancelled = false;
  host.transformReply = () =>
    host.transforms.length === 1
      ? new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1_000_001));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "Content-Type": "image/jpeg" } },
        )
      : new Response(new Uint8Array([1, 2, 3]), {
          headers: { "Content-Type": "image/jpeg" },
        });
  const source = new Uint8Array(1_000_001).fill(42);
  const image = await host.image(source);
  const post = await host.fixture({ featured_image: { id: image.id } });
  await host.publish(post.id);
  assert.equal((await host.record(post.id))?.status, "shared");
  assert.equal(cancelled, true);
  assert.equal(host.transforms.length, 2);
  assert.deepEqual(host.transforms[1].bytes, source);
  assert.deepEqual(host.transforms[1].transform, {
    width: 800,
    height: 800,
    fit: "scale-down",
  });
  assert.equal(host.transforms[1].output.quality, 65);
});

void test("transform failures and persistently oversized results never upload or create a post", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const image = await host.image(new Uint8Array(1_000_001));
  for (const reply of [
    () => {
      throw new Error("Images unavailable");
    },
    () => new Response(null, { status: 503 }),
    () =>
      new Response(new Uint8Array([1]), {
        headers: { "Content-Type": "text/plain" },
      }),
    () => new Response(null, { headers: { "Content-Type": "image/jpeg" } }),
    () =>
      new Response(new Uint8Array(1_000_001), {
        headers: { "Content-Type": "image/jpeg" },
      }),
  ]) {
    host.transformReply = reply;
    const before = host.transforms.length;
    const post = await host.fixture({ featured_image: { id: image.id } });
    await host.publish(post.id);
    assert.equal(
      (await host.record(post.id))?.code,
      "featured_image_unavailable",
    );
    assert.ok(host.transforms.length - before <= 2);
  }
  assert.equal(
    host.requests.some(
      (request) => request.url === UPLOAD_URL || request.url === CREATE_URL,
    ),
    false,
  );
});

void test("a missing Images binding blocks only images requiring transformation", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  host.imagesAvailable = false;
  const large = await host.image(new Uint8Array(1_000_001));
  const blocked = await host.fixture({ featured_image: { id: large.id } });
  await host.publish(blocked.id);
  assert.equal(
    (await host.record(blocked.id))?.code,
    "featured_image_unavailable",
  );
  const small = await host.image();
  const unchanged = await host.fixture({ featured_image: { id: small.id } });
  await host.publish(unchanged.id);
  assert.equal((await host.record(unchanged.id))?.status, "shared");
  const noImage = await host.fixture();
  await host.publish(noImage.id);
  assert.equal((await host.record(noImage.id))?.status, "shared");
  assert.deepEqual(host.transforms, []);
});

void test("missing, over-limit or non-image featured assets stop delivery without an image fallback", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const large = await host.image(new Uint8Array(16 * 1024 * 1024 + 1));
  const text = await host.image(new Uint8Array([1]), "text/plain");
  for (const id of ["missing-asset", large.id, text.id]) {
    const post = await host.fixture({ featured_image: { id } });
    await host.publish(post.id);
    assert.equal(
      (await host.record(post.id))?.code,
      "featured_image_unavailable",
    );
  }
  assert.equal(
    host.requests.some(
      (request) => request.url === UPLOAD_URL || request.url === CREATE_URL,
    ),
    false,
  );
});

void test("rejected or malformed image uploads remain retryable without creating a text-only post", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const image = await host.image();
  for (const reply of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ blob: { unexpected: true } }),
  ]) {
    host.uploadReply = reply;
    const post = await host.fixture({ featured_image: { id: image.id } });
    await host.publish(post.id);
    assert.equal((await host.record(post.id))?.status, "failed");
    assert.equal(
      (await host.record(post.id))?.code,
      "featured_image_unavailable",
    );
    assert.equal((await host.record(post.id))?.accountDid, null);
  }
  assert.equal(
    host.requests.some((request) => request.url === CREATE_URL),
    false,
  );
});

void test("invalid destinations remain unsent without following article URLs", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  for (const data of [
    { redirect_link: "javascript:alert(1)" },
    { redirect_link: "https://user:password@example.com/article" },
    { redirect_link: "not a URL" },
    { legacy_route: "2020/13/invalid" },
  ]) {
    const post = await host.fixture(data);
    await host.publish(post.id);
    assert.equal((await host.record(post.id))?.status, "skipped");
    assert.equal((await host.record(post.id))?.code, "invalid_announcement");
  }
  assert.deepEqual(host.requests, []);
  const corrected = await host.fixture({ redirect_link: "not a URL" });
  await host.publish(corrected.id);
  await host.runtime.handleContentUpdate("posts", corrected.id, {
    data: { redirect_link: "https://example.com/corrected" },
  });
  await host.publish(corrected.id);
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: corrected.id },
  });
  assert.equal((await host.record(corrected.id))?.status, "shared");
});

void test("Worker credentials stay out of settings and missing bindings fail closed", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  Reflect.deleteProperty(process.env, "BLUESKY_APP_PASSWORD");
  const absent = await host.fixture();
  await host.publish(absent.id);
  assert.equal((await host.record(absent.id))?.code, "credentials_unavailable");
  process.env.BLUESKY_APP_PASSWORD = PASSWORD;
  Reflect.deleteProperty(process.env, "PUBLIC_BLUESKY_HANDLE");
  const noHandle = await host.fixture();
  await host.publish(noHandle.id);
  assert.equal(
    (await host.record(noHandle.id))?.code,
    "credentials_unavailable",
  );
  process.env.PUBLIC_BLUESKY_HANDLE = "fixture.bsky.social";
  await host.settings({ enabled: false });
  const disabled = await host.fixture();
  await host.publish(disabled.id);
  assert.equal((await host.record(disabled.id))?.code, "delivery_disabled");
  const saved = await host.settings();
  assert.equal(JSON.stringify(saved).includes(PASSWORD), false);
  assert.deepEqual(Object.keys(plugin.admin.settingsSchema!), [
    "enabled",
    "identifier",
    "appPassword",
  ]);
  assert.equal(
    await new OptionsRepository(host.runtime.db).get(
      `plugin:${plugin.id}:settings:appPassword`,
    ),
    null,
  );
  assert.equal(JSON.stringify(host.logs).includes(PASSWORD), false);
  await host.publish(absent.id);
  assert.equal(
    host.requests.length,
    0,
    "configuration does not trigger an automatic retry",
  );
  const key = process.env.EMDASH_ENCRYPTION_KEY;
  Reflect.deleteProperty(process.env, "EMDASH_ENCRYPTION_KEY");
  const fresh = await host.fixture();
  await host.publish(fresh.id);
  assert.equal((await host.record(fresh.id))?.status, "shared");
  const fallbackSession = host.requests[0];
  assert.equal(fallbackSession.url, SESSION_URL);
  assert.equal(fallbackSession.body.identifier, "fixture.bsky.social");
  assert.equal(fallbackSession.body.password, PASSWORD);
  process.env.EMDASH_ENCRYPTION_KEY = key;
  await host.settings({
    identifier: "override.bsky.social",
    appPassword: "fixture-override-password",
  });
  const overridden = await host.fixture();
  await host.publish(overridden.id);
  assert.equal((await host.record(overridden.id))?.status, "shared");
  const session = host.requests.findLast(
    (request) => request.url === SESSION_URL,
  );
  assert.ok(session);
  assert.equal(session.body.identifier, "override.bsky.social");
  assert.equal(session.body.password, "fixture-override-password");
  const stored = await new OptionsRepository(host.runtime.db).get(
    `plugin:${plugin.id}:settings:appPassword`,
  );
  assert.equal(
    JSON.stringify(stored).includes("fixture-override-password"),
    false,
  );
});

void test("overlapping real publication and duplicate initial events share one atomic claim", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  host.createReply = async () => {
    entered.resolve();
    return release.promise;
  };
  const post = await host.fixture();
  const result = await host.runtime.handleContentPublish("posts", post.id);
  assert.equal(
    result.success,
    true,
    "publication finishes while delivery is still blocked",
  );
  await entered.promise;
  const pending = await host.record(post.id);
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.phase, "creating");
  assert.equal(pending?.accountDid, DID);
  assert.ok(pending?.payload);
  const item = await new ContentRepository(host.runtime.db).findById(
    "posts",
    post.id,
  );
  assert.ok(item);
  await Promise.all([
    host.runtime.hooks.runContentAfterPublish({ ...item }, "posts"),
    host.runtime.hooks.runContentAfterPublish({ ...item }, "posts"),
    host.runtime.handleContentPublish("posts", post.id),
  ]);
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: post.id },
  });
  const status = await host.route({ user: host.admin, csrf: true });
  assert.match(await status.text(), /pending/);
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
  release.resolve(
    Response.json({
      uri: `at://${DID}/app.bsky.feed.post/${pending.rkey}`,
      cid: "fixture-cid",
    }),
  );
  await waitForDeferredTasks();
  assert.equal((await host.record(post.id))?.status, "shared");
});

void test("an accepted create with a lost response stays uncertain with frozen identity and payload across restart", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const remote = new Map<string, unknown>();
  host.createReply = ({ body }) => {
    remote.set(
      `at://${body.repo}/app.bsky.feed.post/${body.rkey}`,
      body.record,
    );
    throw new Error(`Lost response, unsafe vendor text ${PASSWORD} ${TOKEN}`);
  };
  const post = await host.fixture();
  await host.publish(post.id);
  const record = await host.record(post.id);
  assert.equal(record?.status, "uncertain");
  assert.equal(record?.code, "create_outcome_unknown");
  assert.equal(record?.uri, null);
  assert.ok(record?.payload);
  assert.deepEqual(
    remote.get(`at://${DID}/app.bsky.feed.post/${record.rkey}`),
    record.payload,
  );
  await host.restart();
  assert.deepEqual(await host.record(post.id), record);
  await host.runtime.handleContentUpdate("posts", post.id, {
    data: { title: "Changed after uncertain send" },
  });
  await host.publish(post.id);
  assert.deepEqual(await host.record(post.id), record);
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
  const input = { type: "block_action", action_id: "send", value: post.id };
  await host.settings({ enabled: false });
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal((await host.record(post.id))?.status, "uncertain");
  assert.equal((await host.record(post.id))?.code, "delivery_disabled");
  await host.settings();
  host.getReply = () =>
    Response.json({ error: "Unavailable" }, { status: 503 });
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal((await host.record(post.id))?.status, "uncertain");
  host.did = OTHER_DID;
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal((await host.record(post.id))?.code, "account_changed");
  host.did = DID;
  await host.runtime.handleContentUnpublish("posts", post.id);
  host.getReply = ({ body }) => {
    const uri = `at://${body.repo}/app.bsky.feed.post/${body.rkey}`;
    return Response.json({ uri, value: remote.get(uri) });
  };
  const recovered = await host.route({ user: host.admin, csrf: true, input });
  await readBlockResponse(recovered);
  const shared = await host.record(post.id);
  assert.equal(shared?.status, "shared");
  assert.equal(shared?.rkey, record.rkey);
  assert.equal(shared?.accountDid, record.accountDid);
  assert.deepEqual(shared?.payload, record.payload);
  assert.notEqual(shared?.attemptId, record.attemptId);
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
  const serialized = JSON.stringify({
    record: shared,
    logs: host.logs,
    admin: await (await host.route({ user: host.admin, csrf: true })).json(),
  });
  for (const secret of [PASSWORD, TOKEN]) {
    assert.equal(serialized.includes(secret), false);
  }
});

void test("Re-share checks deletion and rebuilds from the current published content and featured image", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  const page = await host.route({ user: host.admin, csrf: true });
  const body = await readBlockResponse(page);
  const table = body.data.blocks.find((block) => block.type === "table");
  assert.ok(table?.type === "table");
  const button = table.rows[0].reshare;
  assertButton(button);
  assert.equal(button.label, "Re-share");
  assert.equal(button.confirm?.confirm, "Check and re-share");
  const input = {
    type: "block_action",
    action_id: button.action_id,
    value: button.value,
  };

  const image = await host.image();
  await host.runtime.handleContentUpdate("posts", post.id, {
    data: {
      title: "Updated title",
      excerpt: "Updated excerpt",
      featured_image: { id: image.id },
    },
  });
  await host.publish(post.id);
  assert.deepEqual(await host.record(post.id), original);
  const response = await host.route({ user: host.admin, csrf: true, input });
  assert.match(await response.text(), /Re-share finished/);
  const replacement = (await host.record(post.id))!;
  assert.equal(replacement.status, "shared");
  assert.notEqual(replacement.rkey, original.rkey);
  assert.equal(replacement.replacesRkey, original.rkey);
  assert.equal(replacement.createdAt, original.createdAt);
  assert.equal(replacement.accountDid, original.accountDid);
  assert.equal(replacement.title, "Updated title");
  assert.equal(replacement.payload?.text, "Updated excerpt");
  assert.ok(replacement.payload);
  assertExternalEmbed(replacement.payload.embed);
  assert.ok(replacement.payload.embed.external.thumb);
  assert.equal(replacement.featuredImageId, image.id);
  const lookups = host.requests.filter(
    (request): request is CapturedRequest<"get"> => isLookupUrl(request.url),
  );
  assert.deepEqual(
    lookups.map((request) => request.body.rkey),
    [original.rkey, replacement.rkey],
  );
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    2,
  );
  assert.equal(
    host.requests.filter((request) => request.url === UPLOAD_URL).length,
    1,
  );
});

void test("Re-share leaves shared delivery unchanged unless Bluesky explicitly confirms deletion", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  const input = {
    type: "block_action",
    action_id: "reshare",
    value: { sourceId: post.id, rkey: original.rkey, unresolved: false },
  };
  for (const reply of [
    () => Response.json({ uri: original.uri, value: original.payload }),
    () => Response.json({ error: "RecordNotFound" }, { status: 404 }),
    () => Response.json({ error: "RecordNotFound" }, { status: 503 }),
    () => Response.json({ error: "AuthRequired" }, { status: 401 }),
    () => new Response("Malformed reply", { status: 400 }),
    () => {
      throw new Error(`Network failure ${TOKEN}`);
    },
  ]) {
    host.getReply = reply;
    await host.route({ user: host.admin, csrf: true, input });
    assert.deepEqual(await host.record(post.id), original);
  }
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    1,
  );
  assert.equal(
    host.requests.some((request) => request.url === UPLOAD_URL),
    false,
  );
  assert.equal(JSON.stringify(host.logs).includes(TOKEN), false);
});

void test("Re-share preserves the original on configuration, account, content or image preparation failures", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  const input = {
    type: "block_action",
    action_id: "reshare",
    value: { sourceId: post.id, rkey: original.rkey, unresolved: false },
  };
  await host.settings({ enabled: false });
  const before = host.requests.length;
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal(host.requests.length, before);
  assert.deepEqual(await host.record(post.id), original);
  await host.settings();
  host.did = OTHER_DID;
  await host.route({ user: host.admin, csrf: true, input });
  assert.deepEqual(await host.record(post.id), original);
  host.did = DID;
  await host.runtime.handleContentUpdate("posts", post.id, {
    data: { redirect_link: "javascript:alert(1)" },
  });
  await host.publish(post.id);
  await host.route({ user: host.admin, csrf: true, input });
  assert.deepEqual(await host.record(post.id), original);
  await host.runtime.handleContentUpdate("posts", post.id, {
    data: { redirect_link: "", featured_image: { id: "missing-image" } },
  });
  await host.publish(post.id);
  await host.route({ user: host.admin, csrf: true, input });
  assert.deepEqual(await host.record(post.id), original);
  await host.runtime.handleContentUnpublish("posts", post.id);
  await host.route({ user: host.admin, csrf: true, input });
  assert.deepEqual(await host.record(post.id), original);
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    1,
  );
});

void test("overlapping Re-share requests and stale completed actions cannot create two replacements", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  const input = {
    type: "block_action",
    action_id: "reshare",
    value: { sourceId: post.id, rkey: original.rkey, unresolved: false },
  };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let oldLookups = 0;
  host.getReply = ({ body }) => {
    if (body.rkey === original.rkey && ++oldLookups === 1) {
      entered.resolve();
      return release.promise;
    }
    return Response.json({ error: "RecordNotFound" }, { status: 400 });
  };
  const first = host.route({ user: host.admin, csrf: true, input });
  await entered.promise;
  await host.route({ user: host.admin, csrf: true, input });
  release.resolve(Response.json({ error: "RecordNotFound" }, { status: 400 }));
  await first;
  const replacement = (await host.record(post.id))!;
  assert.equal(replacement.status, "shared");
  assert.notEqual(replacement.rkey, original.rkey);
  const before = host.requests.length;
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal(host.requests.length, before);
  assert.deepEqual(await host.record(post.id), replacement);
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    2,
  );
});

void test("an interrupted Re-share recovers its frozen replacement after restart", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  host.createReply = () => {
    throw new Error("Create response lost");
  };
  const input = {
    type: "block_action",
    action_id: "reshare",
    value: { sourceId: post.id, rkey: original.rkey, unresolved: false },
  };
  await host.route({ user: host.admin, csrf: true, input });
  const replacement = (await host.record(post.id))!;
  assert.equal(replacement.status, "uncertain");
  assert.notEqual(replacement.rkey, original.rkey);
  await host.restart();
  host.getReply = () =>
    Response.json({
      uri: `at://${DID}/app.bsky.feed.post/${replacement.rkey}`,
      value: replacement.payload,
    });
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: post.id },
  });
  assert.equal((await host.record(post.id))?.status, "shared");
  assert.equal((await host.record(post.id))?.rkey, replacement.rkey);
  assert.deepEqual((await host.record(post.id))?.payload, replacement.payload);
  assert.equal(
    host.requests.filter((request) => request.url === CREATE_URL).length,
    2,
  );
});

void test("Re-share requires authorization, CSRF and the displayed shared record key", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  await host.publish(post.id);
  const original = (await host.record(post.id))!;
  const input = {
    type: "block_action",
    action_id: "reshare",
    value: { sourceId: post.id, rkey: original.rkey, unresolved: false },
  };
  const before = host.requests.length;
  assert.equal((await host.route({ input })).status, 401);
  assert.equal(
    (await host.route({ user: host.subscriber, csrf: true, input })).status,
    403,
  );
  assert.equal((await host.route({ user: host.admin, input })).status, 403);
  for (const value of [
    post.id,
    { sourceId: post.id, unresolved: false },
    { ...input.value, rkey: "" },
  ]) {
    const response = await host.route({
      user: host.admin,
      csrf: true,
      input: { ...input, value },
    });
    assert.match(await response.text(), /Invalid announcement action/);
  }
  await host.route({
    user: host.admin,
    csrf: true,
    input: { ...input, value: { ...input.value, rkey: "stale-key" } },
  });
  assert.equal(host.requests.length, before);
  assert.deepEqual(await host.record(post.id), original);
});

void test("manual Send recovers skipped records, serializes clicks and rechecks publication", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  const post = await host.fixture();
  const unpublished = await host.fixture();
  await host.publish(post.id);
  await host.publish(unpublished.id);
  const original = await host.record(post.id);
  assert.equal(original?.status, "skipped");
  await host.settings();
  await host.runtime.handleContentUnpublish("posts", unpublished.id);
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: unpublished.id },
  });
  assert.equal(
    (await host.record(unpublished.id))?.code,
    "source_not_published",
  );
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 0);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  host.createReply = async () => {
    entered.resolve();
    return release.promise;
  };
  const input = { type: "block_action", action_id: "send", value: post.id };
  const first = host.route({ user: host.admin, csrf: true, input });
  await entered.promise;
  await host.route({ user: host.admin, csrf: true, input });
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
  release.resolve(
    Response.json({
      uri: `at://${DID}/app.bsky.feed.post/${original.rkey}`,
      cid: "fixture-cid",
    }),
  );
  assert.equal((await first).status, 200);
  const shared = await host.record(post.id);
  assert.equal(shared?.status, "shared");
  assert.equal(shared?.rkey, original?.rkey);
  assert.deepEqual(shared?.payload, original?.payload);
});

void test("definite rejection, server failures, mismatched success and account changes have safe durable outcomes", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  for (const [reply, expected] of [
    [
      () =>
        Response.json(
          { error: "InvalidRequest", message: PASSWORD },
          { status: 400 },
        ),
      "failed",
    ],
    [
      () =>
        Response.json(
          { error: "InternalServerError", message: TOKEN },
          { status: 500 },
        ),
      "uncertain",
    ],
    [
      () => Response.json({ error: "RecordAlreadyExists" }, { status: 400 }),
      "uncertain",
    ],
    [
      () =>
        Response.json({
          uri: `at://${DID}/app.bsky.feed.post/different`,
          cid: "fixture-cid",
        }),
      "uncertain",
    ],
  ] as const) {
    host.createReply = reply;
    const post = await host.fixture();
    await host.publish(post.id);
    assert.equal((await host.record(post.id))?.status, expected);
    await host.publish(post.id);
  }
  const creates = host.requests.filter((r) => r.url === CREATE_URL).length;
  host.did = OTHER_DID;
  const changed = await host.fixture();
  await host.publish(changed.id);
  assert.equal((await host.record(changed.id))?.code, "account_changed");
  assert.equal(
    host.requests.filter((r) => r.url === CREATE_URL).length,
    creates,
  );
  assert.deepEqual(
    await new OptionsRepository(host.runtime.db).get(
      `plugin:${plugin.id}:${ACCOUNT_KEY}`,
    ),
    { did: DID },
  );
  const rows = await host.runtime.db
    .selectFrom("_plugin_storage")
    .select("data")
    .where("plugin_id", "=", plugin.id)
    .execute();
  for (const secret of [PASSWORD, TOKEN]) {
    assert.equal(
      JSON.stringify({ rows, logs: host.logs }).includes(secret),
      false,
    );
  }
});

void test("only the active attempt finalizes; stale pending recovery reconciles after restart", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  host.createReply = async () => {
    entered.resolve();
    return release.promise;
  };
  const post = await host.fixture();
  assert.equal(
    (await host.runtime.handleContentPublish("posts", post.id)).success,
    true,
  );
  await entered.promise;
  const active = await host.record(post.id);
  assert.ok(active);
  const fenced = { ...active, attemptId: "new-owner-fixture" };
  // A future recovery claim can fence a late native hook without trusting its
  // local state. Establish that durable state through the real database.
  await host.runtime.db
    .updateTable("_plugin_storage")
    .set({ data: JSON.stringify(fenced) })
    .where("plugin_id", "=", plugin.id)
    .where("collection", "=", "deliveries")
    .where("id", "=", post.id)
    .execute();
  release.resolve(
    Response.json({
      uri: `at://${DID}/app.bsky.feed.post/${active.rkey}`,
      cid: "fixture-cid",
    }),
  );
  await waitForDeferredTasks();
  assert.deepEqual(await host.record(post.id), fenced);
  assert.match(JSON.stringify(host.logs), /lost its claim/);
  await host.restart();
  await host.publish(post.id);
  assert.deepEqual(await host.record(post.id), fenced);
  assert.equal(host.requests.filter((r) => r.url === CREATE_URL).length, 1);
  // Only expiration permits a recovery claim. The default mock lookup explicitly
  // reports RecordNotFound, so the same identity can be created again safely.
  await host.runtime.db
    .updateTable("_plugin_storage")
    .set({
      data: JSON.stringify({
        ...fenced,
        updatedAt: "2000-01-01T00:00:00.000Z",
      }),
    })
    .where("plugin_id", "=", plugin.id)
    .where("collection", "=", "deliveries")
    .where("id", "=", post.id)
    .execute();
  host.createReply = defaultCreateReply;
  await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send", value: post.id },
  });
  const recovered = await host.record(post.id);
  assert.equal(recovered?.status, "shared");
  assert.equal(recovered?.rkey, active.rkey);
  assert.deepEqual(recovered?.payload, active.payload);
  assert.notEqual(recovered?.attemptId, fenced.attemptId);
  assert.equal(
    host.requests.filter((r) => r.url.startsWith(GET_URL)).length,
    1,
  );
});

void test("native recovery routes enforce permission, CSRF, methods and action validation", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  const post = await host.fixture();
  await host.publish(post.id);
  const before = await host.record(post.id);
  const input = { type: "block_action", action_id: "send", value: post.id };
  assert.equal((await host.route({ input })).status, 401);
  assert.equal(
    (await host.route({ user: host.subscriber, csrf: true, input })).status,
    403,
  );
  assert.equal((await host.route({ user: host.admin, input })).status, 403);
  assert.deepEqual(await host.record(post.id), before);
  assert.equal(
    (await host.route({ user: host.admin, csrf: true, method: "GET" })).status,
    405,
  );
  const response = await host.route({ user: host.admin, csrf: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const body = await readBlockResponse(response);
  assert.match(JSON.stringify(body), /action_id.*send/i);
  const action = await host.route({
    user: host.admin,
    csrf: true,
    input: { type: "block_action", action_id: "send" },
  });
  assert.match(await action.text(), /Invalid announcement action/);
  assert.deepEqual(host.requests, []);
});

void test("authentication errors and untrusted session destinations never receive a repository write", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  for (const reply of [
    () =>
      Response.json(
        { error: "AuthenticationRequired", message: PASSWORD },
        { status: 401 },
      ),
    () => {
      throw new Error(`Unsafe authentication failure ${PASSWORD}`);
    },
    () => Response.json({ did: DID }),
    () => Response.json({ did: "https://evil.example", accessJwt: TOKEN }),
    () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/auth" },
      }),
  ]) {
    host.sessionReply = reply;
    const post = await host.fixture();
    await host.publish(post.id);
    assert.equal((await host.record(post.id))?.status, "failed");
  }
  assert.equal(
    host.requests.some((request) => request.url === CREATE_URL),
    false,
  );
  host.sessionReply = () =>
    Response.json({
      did: DID,
      accessJwt: TOKEN,
      didDoc: { service: [{ serviceEndpoint: "https://evil.example" }] },
    });
  const post = await host.fixture();
  await host.publish(post.id);
  assert.equal((await host.record(post.id))?.status, "shared");
  assert.equal(
    host.requests.every((request) =>
      [SESSION_URL, CREATE_URL].includes(request.url),
    ),
    true,
  );
  for (const secret of [PASSWORD, TOKEN]) {
    assert.equal(JSON.stringify(host.logs).includes(secret), false);
  }
});

void test("a failed initial storage write leaves publication intact and reports the unrecoverable event gap", async (t) => {
  const host = await nativeHost();
  t.after(() => host.dispose());
  await host.start();
  await host.settings();
  const post = await host.fixture();
  // Break only this temporary fixture's delivery table, not editorial storage.
  await host.runtime.db.schema
    .alterTable("_plugin_storage")
    .renameTo("_fixture_storage_unavailable")
    .execute();
  try {
    await host.publish(post.id);
    assert.equal(
      (await new ContentRepository(host.runtime.db).findById("posts", post.id))
        ?.status,
      "published",
    );
    assert.equal(host.requests.length, 0);
    assert.match(JSON.stringify(host.logs), /hook or storage failed/);
  } finally {
    await host.runtime.db.schema
      .alterTable("_fixture_storage_unavailable")
      .renameTo("_plugin_storage")
      .execute();
  }
  assert.equal(
    await host.record(post.id),
    null,
    "publication and delivery are not a transaction",
  );
});
