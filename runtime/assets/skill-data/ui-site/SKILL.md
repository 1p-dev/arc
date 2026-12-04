---
name: ui-site
description: "Two Admin pages: Branding (/admin/branding), the instance name, description, logo and app icon, and User (/admin/user), the operator as their contact card shows them with the way to that card, and the theme. Load when the operator asks to rename the installation, change its logo or icon, asks for brand colours (there are none since 2026-10-13), wants to change their own name or picture, or wants the animation behind the chat input turned off or back on."
tags: [branding, brand, logo, display-logo, icon, app-icon, colours, colors, accent, instance-name, description, user, profile, avatar, role, theme, browser-local, dark-mode, contact-card, sign-in-logo, working-animation, animation, cube-swarm]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F3A8"
disable-model-invocation: true
---

# Admin → Branding and Admin → User

Two separate pages, because they answer different questions. **Branding** (`/admin/branding`) is how the installation looks to everyone: its name and description, and its two brand images. **User** (`/admin/user`) has two sections. **You** shows the operator as Player One shows them (their picture, name and the line under it, read from their own contact card) with an **Open your contact card** button, and a **Use my Gravatar** switch, off by default: on, the app shows their picture from gravatar.com when their name is their email and the card has no picture, and each load sends Gravatar a hash of that email; off, nothing goes to Gravatar and they show as their card's picture or initials. It is the operator's own privacy setting: no agent tool sets it, so when they ask, point them to the switch. Since 2026-09-23 their name, the line under it and their picture live on that card in Contacts (moved there once from Branding), and neither page edits them; Branding has a line linking to the card. **Theme** is a Light, Dark or System choice, browser-local and changing nothing anyone else sees.

They were one page with two tabs until 2026-08-17. The old `/admin/branding/user` redirects to `/admin/user`, so links already written into transcripts still land, but say **User** when telling an operator where to go. The Advanced and Development switches, Flush caches, Restart runtime and the component versions are on **Admin → Runtime**, not on either.

## You can act on these

- **Branding** -- the instance name and description, and two separate brand images: the **display logo** (a proportional wordmark, kept at its own aspect ratio -- shown at the top of the sign-in screen and of the page that approves a Sidekick connection, and in the link-preview image; when one is set, the sign-in screen moves Player One's own mark below its description, and with none it shows Player One's mark alone. The sign-in panel is dark and the logo is shown as is, so a logo with dark lettering can be hard to read there: suggest a version with light lettering if the operator mentions it) and the **app icon** (always cropped square -- the browser tab favicon, the apple-touch icon and the installed-app icon). The tab shows the app icon on Admin, under All projects, before sign-in, and in a project still on its default avatar; elsewhere the tab wears what the page is about, as a round badge: on a chat with an agent or one of the agent's own pages, the agent's picture (its initial if the picture cannot be drawn), otherwise the current project's own image, icon or initials, as the sidebar's project row draws it. So an operator who sees a different tab icon in a project has not lost their app icon: it is still what the tab falls back to. Each image uploads and saves on its own, so changing one never touches the other; the image uploads themselves happen on the page. The name and description are server-side config you can change: the `config-safety` skill governs the write (state exactly what you will set, get a yes, then write). Talk to the operator about "your installation's name and logo", not config keys.

Branding is one section, **Identity** (name, description, the two images and a live app preview), with one **Save branding**. A site that has not been given a name is called **Arc**, which is the placeholder in the name field and what the tab title, the sidebar and the installed app's label show; saving the field empty or as Arc keeps no name of its own, so the site stays called whatever the product is called. An installation an older build had named Player One (or Easy) before the operator chose anything reads as Arc too. A name the operator types is theirs and is kept. There are no brand colours: the Topbar, Topbar icons and Accent colours were removed on 2026-10-13 because nothing used them any more, and the app keeps its own neutral light and dark theme. If the operator asks for a brand colour, say so plainly; do not write `topbarColor`, `accentColor` or `topbarIconColor`, which the runtime accepts and ignores. Nor is there a topbar logo any more (it went the same day, with the top bar it sat on): the display logo and the app icon are the only brand images, and `topbarLogoDataUrl` is likewise accepted and ignored. **Theme** now sits on the User page instead, under the operator's card: it is browser-local, applies immediately and saves nothing, so it never belonged with settings that need a confirmed write.
- **Their own name and line** -- on their contact card, not here: change them with the `contacts_manage` tool when asked (the `contacts-manage` skill says how), or send them to the card; the picture is set in the card's editor, beside their timezone and the notes their agents read (the `ui-contacts` skill). The theme on the User page is a browser switch, not config: you cannot set it, but you can say where it is. The same holds for **Working animation** (the coloured cubes behind the chat input while an agent works): it is turned off from the small pop-up that appears when the pointer rests on the animation (desktop), and turned back on (or off, on a phone) in a chat's **Chat settings**, under **All chats › Display**, where it moved from the User page on 2026-11-13 with the other settings for every chat (the `player-one-ui` skill).

## Related places

Common destinations from here, shown to the operator as readable labels, never bare paths; or use the `page.navigate` panel command when they ask to be taken there:

- Runtime (switches, cache flush, restart, versions) -- `/admin/gateway`
- Accounts -- `/admin/accounts`
- Routing & Models (default strategy and rules) -- `/admin/routing`
- Chat Index -- `/admin/search`
- Fold Community -- `/admin/fold`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-safety` skill -- the confirm-before-write contract for any config change.
- The `heal-models-providers` skill -- when to flush caches and what else to check.

## Not on this page

Flush caches, Restart runtime, the Advanced and Development switches and the component versions all live on **Admin → Runtime** (`/admin/gateway`). Send the operator there rather than describing them as if they were here.
