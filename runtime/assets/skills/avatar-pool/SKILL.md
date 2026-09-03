---
name: avatar-pool
description: How to pick a face from the spare avatar pool -- for a newly forged agent, or to change YOUR OWN avatar (any agent can restyle itself; omit agentId in avatar_set). Browse with avatar_browse (filter by gender/category/text, show previews by embedding each result's imageUrl in chat markdown, never inlined bytes), assign with avatar_set source "pool:<slug>", match the persona name to the avatar's apparent gender, and how the pool is hosted (bundled images served by the /__avatar-pool__/<slug> runtime route). Load when forging a CRAFT or synthesised agent (they ship no avatar), when swapping an agent's look, or when asked to change your own avatar. Referenced by agent-router, forge, synthesise-peks.
metadata:
  openclaw:
    emoji: "\U0001F5BC"
    always: false
disable-model-invocation: true
---

# The spare avatar pool

Every catalogue **pack** ships its own avatar, but a **CRAFT** build (`agent_forge`
with a hand-written `roleBody`) or a **synthesised** pack (`agent_forge` with
`synthesisedDir`) starts with **no avatar**. The platform bundles a pool of ~160
spare, professionally-styled avatars you assign to those agents (or use to swap a
pack's default look). **Every suggestion is a fresh face** -- duplication is guarded
twice: images worn by a catalogue pack are excluded when the index is built, and
images already worn by one of *this instance's* live agents are hidden at browse
time (the result notes how many were hidden; `includeUsed: true` shows them too,
flagged `inUse` and sorted last -- only reach for one deliberately, e.g. the
operator wants matching faces). Two tools do the whole job: **`avatar_browse`** to
pick, **`avatar_set`** to apply.

## 1. Browse -- `avatar_browse`

`avatar_browse({ gender?, category?, query?, limit? })` returns pool entries,
each `{ slug, name, gender, description, category, imageUrl }`:

- **Filter** to narrow the pool: `gender` (`male` | `female` | `androgynous`),
  `category` (loose contains-match on the source group, e.g. `finance`, `dev`,
  `sales`), `query` (free-text over name/description/category). `limit` caps
  results (default 10, max 25). **Order is randomised on every call**, so the
  pool churns -- browse again for a different set; don't assume a stable order.
- **`description`** is a one-line read of the face (age, attire, vibe, the persona
  it suits) -- use it to judge fit.
- **`imageUrl`** is a relative runtime path (`/__avatar-pool__/<slug>`) that the
  chat UI resolves against the platform origin -- it IS the preview.

**Show, don't tell.** When the operator is choosing, browse with a tight filter
and embed the shortlist's images in your chat reply as markdown --
`![Nadia](/__avatar-pool__/content-newsletter-writer)` -- so they pick by sight,
not by slug. **Never fetch, inline, or paste image bytes / base64 data URLs**:
the URL embed renders the same preview for a few characters, while inlined
bytes flood the context (see `agent-avatar-inline-bloat`).

## 2. Assign -- `avatar_set`

`avatar_set({ source: "pool:<slug>" })` copies that pool image into the agent's
workspace as its avatar. (`source` also accepts an `http(s)` URL or a `data:`
URL if the operator supplies their own image.)

- **Changing YOUR OWN avatar** (any agent may): omit `agentId` -- the tool
  targets you. Browse, show the operator the shortlist, apply the pick.
- **Changing ANOTHER agent's avatar** (main only): pass its `agentId` -- e.g.
  right after `agent_forge` returns a new agent's id. Non-main callers get
  `not_permitted`; don't retry with tricks, just tell the operator to ask main.

## 3. Match the name to the gender

The persona **name** must read as the same gender as the **face**. Unisex names
(Sam, Quinn, Wren, Pax…) fit any avatar; a strongly-gendered name must match the
image. **The pool's own FirstName labels are NOT reliable** -- always trust the
`gender` field `avatar_browse` returns (read from the image), not the slug.

## How the pool is hosted (reference)

- Images ship as real files at `plugin/assets/avatar-pool/<slug>.webp` (bundled
  with the plugin -- the Dockerfile copies the tree; no base64 inlining).
- A metadata index `plugin/assets/avatar-pool/index.json`
  (`slug/name/gender/description/category`) is generated at build by
  `plugin/scripts/build-avatar-pool-index.mjs` from the catalogue
  `planning/agent-template-catalogue/avatar-gender-pool.json`. `avatar_browse`
  reads this index; it never walks the image dir.
- At run time the runtime serves each image at **`/__avatar-pool__/<slug>`**
  (`plugin/src/register/http-routes.ts`, `image/webp`, kebab-slug whitelist +
  path-traversal guard), which is what `imageUrl` points to. To add avatars: drop
  new `<slug>.webp` files in and rebuild the index.

Go deeper: the enrichment/classification lives in the catalogue JSON; the shared
`avatarPoolDir()` resolver is in `plugin/src/agent-provision.ts`.
