# Content and media

Read posts and pages from EmDash. The original files in `_archive/content/` are historical source, not a live collection. Keep historical image URLs under `public/` available.

Use `getPostPath()` in `src/lib/posts.ts` to build local post URLs. The imported `legacy_route` stays independent of the editable CMS slug. Redirect posts appear in public listings only when published and link directly to their external destination; they have no local article route. Keep signed previews working for drafts.

The header avatar comes from the published Home page's optional `avatar` image field, or from the draft in a signed preview. If a restored local site has articles but no avatar, check for the field and image assignment before changing the renderer.
