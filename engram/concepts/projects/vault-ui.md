---
created: 2026-07-24
updated: 2026-09-30
---

# Vault UI

The operator-facing vault pages: the list at `/manage/vault/items` and the item detail at `/manage/vault/<itemId>`. Reworked over several operator feedback rounds on 2026-07-19 and 2026-07-20, on top of the project-ACL feature (`1bc3ec120`). The store, service, broker, migration and agent tools are an internal note; this doc covers only the browser surface. Full narrative in an internal note and an internal note.

## Routes

`App.tsx:184` mounts one wildcard route, `/manage/vault/*`, rendering `ui/src/pages/Vault.tsx`; `/settings/vault` is a `<Navigate to="/manage/vault" replace />`. `Vault.tsx` is a 62-line router: it splits the pathname, matches `LIST_TABS = ["items", "requests", "activity"]`, and treats anything else as an item id whose second segment matches `ITEM_TABS = ["requests", "activity"]` with `overview` as the fallback. Both bodies render inside `PageShell maxWidth="wide" padding="p-4 sm:p-6"`.

A settled `?request=` link shows “already approved, denied or expired” and an Activity link only after both item and capability pending queues have answered and the item queue covers every project. A project-filtered or still-loading queue cannot establish that a request is gone.

Bare paths redirect: `/manage/vault` goes to `/manage/vault/items`, and an item id with no tab renders Overview. A `?request=<id>` deep link redirects into the matching Requests tab (`/manage/vault/requests?request=...` or `/manage/vault/<itemId>/requests?request=...`) and highlights the row. The plugin produces that link from `vaultReviewPath` (`plugin/src/tools/oc-vault.ts:111`), which emits the bare `/manage/vault?request=<id>` and relies on the redirect.

`Layout.tsx` carries `pageInfo` entries for `/manage/vault`, `/manage/vault/items` ("Encrypted credentials and secure notes"), `/manage/vault/requests` ("Access requests") and `/manage/vault/activity` ("Sharing history and audit"). The item branch (`Layout.tsx:1600`) matches any `/manage/vault/` path that is *not* one of those three statics and titles it "Vault item". Its subtitle is the item title, published by `VaultItemDetails` through `useSetPageSubtitle('/manage/vault/<itemId>')` and read by `usePageSubtitle` on the pathname stripped of a trailing `/requests` or `/activity` (`Layout.tsx:1430`). Layout owns the page title; the component only feeds the subtitle.

**Superseded 2026-07-20 by the path routes above:** tab state used to live in a query parameter. That made the `?request=` deep link sticky, because the param kept re-forcing the Requests tab forever. With tab state in the path, `?request=` only steers the initial redirect and is dropped on the next tab switch, and browser back walks tab history.

## Tabs and page structure

Both pages use the house underline `Tabs` (`TabsList variant="underline"`). List tabs are **Items / Requests / Activity**; item tabs are **Overview / Requests / Activity**. Tab switching goes through `useTabNavigate(basePath, defaultTab)` from `VaultAccessPanels.tsx`, which navigates to `basePath` for the default tab and `basePath/<tab>` otherwise.

Pending operator access requests are the only prominent thing besides the list itself: a `PendingBadge` warn count on the Requests trigger, a slim amber notice with a "Review" link at the top of the Items tab, and an amber left edge on pending rows (destructive red for deny and block requests). Grant history and the redacted audit live in Activity, not at the top of the page: the list Activity tab is `GrantHistoryPanel limit={200}` plus `AuditPanel` (`VaultSection.tsx:1009-1010`), while the item Activity tab is `GrantHistoryPanel ref={ref} limit={100}` with no audit panel (`VaultItemDetails.tsx:907-909`). The migration import panel sits at the bottom of the Items tab, below the list; its Import action confirms through `window.confirm` before calling `api.migrationImport()`.

The Items toolbar is one flex row: search input, type `Select`, matching-count status text and ghost actions, all `h-11 ... sm:h-8` so touch targets stay large on mobile and the row stays dense on desktop. The Requests tab adds an "All projects" checkbox that flips the queue between the whole installation and the selected project.

## Shared access panels

`ui/src/components/settings/VaultAccessPanels.tsx` (308 lines) is the shared module both pages import. Exports:

- `useAccessRequests({ ref?, allProjects = true, highlightId? })` -- React Query on `["vault", "access-requests", ref?.id ?? "all", allProjects, selectedProjectId]` with `staleTime: 3_000` and `refetchInterval: 15_000`, so the tab badge stays current. Sorts the highlighted request first, then newest first. Returns `{ requests, isPending, busyId, decide }`; `decide` posts the approve/deny, invalidates the `access-requests`, `access-history` and `item` query keys, and toasts "Access granted" / "Request denied".
- `useTabNavigate(basePath, defaultTab)` -- the path-driven tab switch described above.
- `AccessRequestsPanel` -- flat rows with approve/deny buttons, `showItemLink` for the list page, severity left edge, and an amber tint on the highlighted row.
- `GrantHistoryPanel({ ref?, limit = 200, title = "Sharing changes" })` -- append-only grant, block and decision events, global or per item.
- `PendingBadge({ count })` -- `Badge variant="warn"`, renders nothing at zero.

The other agent's top-of-page `VaultAccessActivity` panel was absorbed into this module and the file deleted; it no longer exists in the tree.

September 24 request context names the actual project (its id if no record exists), never “the current project”; an unscoped access target is “every project”. `listAccessRequests` includes item titles from metadata and each list row names its item. Capability requests have their own section and approval review dialog. The card's closed Details toggle was deliberately unchanged. Process-inspection capability requests now get a deduplicated bell entry, but their decisions still do not resume the requesting chat; see an internal note.

Copy in this module is deliberately consumer-language. `ACTION_LABELS` maps the wire actions to plain verbs (`discover` renders as "find"), and `eventLabel` renders `grant-created` as "Access granted" or "Access blocked", `access-mode-changed` as "Sharing control changed". Model-facing assist text keeps the technical terms.

## Item page: sharing

`VaultItemDetails.tsx` (913 lines) renders the Share section as multi-select avatar chips rather than a form. `AccessChip` is an `h-9` pill with a `h-5` avatar, `text-sm` label and an inline remove button; `addChipTrigger(label)` is the dashed `+ Add` counterpart passed as the pickers' `trigger`. Add and remove call `grant`/`revoke` immediately and refetch, so the chips always mirror server state rather than a local draft.

Agent chips are grouped by their scope project: a slim project label row per group, home project first then alphabetical, plus an "Anywhere" row for global entries (all-trusted-agents and grants with no `projectId`). New agent grants take their scope from a `ProjectPicker` rendered as an `in <project> ⌄` text trigger, defaulting to the item's home project, with `specialOption={{ value: "all", label: "All projects", hint: "Including projects created later" }}` for the operator-only global grant.

**Superseded 2026-07-20:** on 2026-07-19 the scope was written into the chip label itself ("Main in Home"). Chips now carry the agent name only, and the group label row supplies the scope. The `<principal> in <project>` phrasing survives in `grantLabel` (defined at `VaultItemDetails.tsx:483`), which has a single call site at line 833 inside the Other access rows, not chips. The Approved access rows cannot call it: they iterate `bindings` (VaultUseBinding) and render `binding.principalId ?? binding.principalType` on a separate `via <consumer> · <project or "all projects"> · approved <date>` line, so there is no `VaultGrant` to pass.

Approved access and Other access are two `lg:grid-cols-2` columns when Other has entries and a single column when it is empty. Other access covers blocked principals (rendered "Blocked" when `grant.effect === "deny"`) and grants made outside project and agent sharing. The Share section's header has its own divider (`border-t border-border/40`), and the Share section itself, the first `Section` under the item Overview tab strip, overrides the local `Section` helper default (`border-t border-border/50 pt-4`, lines 142-156) with `border-t-0 pt-0` at line 598 so it does not double-border. That is the only `border-t-0` in the vault tree: `VaultSection.tsx` has no such helper, and none of its bordered sections (532, 590) fall first under a tab strip.

The old per-use Main-approval hop (`VaultUseRequest`) is a removed mechanic, so the item page's use-requests section was dropped entirely. Grants now drive use bindings automatically.

## Shared pickers

`ui/src/components/AgentPicker.tsx` and `ui/src/components/ProjectPicker.tsx` are the house choosers: nub-anchored popover, flush search box, avatar plus name plus description rows. Both take `trigger?: ReactElement` (rendered `asChild`, used for the `+ Add` chip and the `in <project>` text control) and `excludeIds?: string[]` to hide already-chosen entries. `ProjectPicker` orders through `orderProjectsByPinned(projects, pinnedProjectIds, recentProjectUsage)` and takes an optional `specialOption`; `AgentPicker` preserves the caller's agent order and exports `AGENT_PICKER_ALL_TRUSTED = "trusted-agents"` for the optional all-trusted-agents row (`includeAllTrusted`). Neither auto-focuses its search box on mobile, to avoid opening the keyboard.

Adoption is still partial: `ui/src/pages/Index.tsx` continues to inline its own `AgentPickerPanel` rather than importing the shared component. Noted for later.

## Icons, colour and density

Colour is used sparingly and always linked to function; the conventions are written up in `dev-skills/ui-design/SKILL.md`.

- A golden `KeyRound` (`text-yellow-500 dark:text-yellow-400`, `aria-label="Stored natively in the vault"`) marks natively stored items; a muted `FileKey2` marks legacy ones. The discriminator is `item.metadata.exposure === "legacy-exposed"`, and the same pair appears on list rows (`h-4`) and on the item title line (`h-5`, inline so the title text spans full width).
- Severity left edges: `border-l-amber-400 dark:border-l-amber-500` for pending, `border-l-destructive` for deny and block.
- Chips use the workspace-style brand hover, `hover:border-brand-icon/40` with the soft brand-glow shadow.
- Rows are flat with subtle dividers instead of per-item cards, with a nub-anchored actions menu at the right. Vault list rows use `RowActionsDropdown` (from `ui/src/components/RowActionsMenu.tsx`, which also exports `RowActionsContextMenu` and the `RowAction` type) wrapped in `RowActionsContextMenu`, with `arrow` for the nub. Status is an inline line, not stat cards.
- Newly added chips get a fade-and-zoom entrance. The `animate-in fade-in-0 zoom-in-95 motion-reduce:animate-none` classes sit on every `AccessChip`, but they only run on mount, so stable keys are what confine the animation to the chip that was actually just added. Agent chips key on `${chip.id}:${chip.projectId ?? ""}` (`renderAgentChip`, line 468), and it is that `projectId` suffix that stops a regrouped agent chip from re-animating; project chips key on `chip.id` alone (line 620), and the trusted-agents chip carries no key of that shape.
- Tag and alias chips are clickable. On list rows a click calls `onSearch(chip.value)` and sets the search box; on the item page it navigates to `/manage/vault/items?query=<value>`, and `VaultSection` seeds its query state from the `query` search param on mount (`useState(() => searchParams.get("query") ?? "")`). Rows show at most four chips plus a `+N` badge.

## Verification and incidents

`npx tsc -b`, eslint and `ui/src/test/vault-api.test.ts` (6 tests) passed after each round; LF endings were normalised. Look-and-feel iteration ran live against the operator's running instance with feedback rounds in chat.

Shared-tree incident, resolved. While the global-grant work was uncommitted, another agent's broad `git add` swept sentinel hunks in `service.ts` into their staging, and their commit `836f6628e` (duplicate coalescing) carried those hunks along. Resolution: verified the sentinel logic was intact in HEAD, re-ran the vault service tests (21/21) against their refactored service, and committed the remainder separately as `53ed51faa`. Their staging was never reset. The git-discipline rule this reconfirms: before committing any file in a hot tree, check `git diff` and `git diff --cached` for foreign hunks first.

## Commits

`1bc3ec120` project ACL (the base), `13c4365ae` path routes and deep-link fix, `45129343a` golden key in the list, `73dffef35` chip grouping by scope project, `fc4374a01` agent scope picker, `53ed51faa` global grants UI plus tests, `2fce794d4` share header divider, `132400c1b` item-page key icon, `5d13d8542` chip entrance animation, `ddf85798b` two-column access sections and dropped double separator, `bb3cad5a8` clickable tag and alias chips.

## History

- 2026-07-24: Created from the 2026-07-19 rework note and the 2026-07-20 follow-ups note. Recorded the path routes as current and the query-driven tab state as superseded. Verified against the tree and corrected three note claims: the tab hook is `useTabNavigate(basePath, defaultTab)`, not `useVaultTab`; agent chips no longer carry an inline "in Home" scope suffix (the group label row does it, and `grantLabel` keeps the phrasing for grant rows only); pinned and recent ordering belongs to `ProjectPicker` alone, `AgentPicker` keeps the caller's order.
- 2026-07-24: Tightened four claims after an adversarial code review. `grantLabel` is used only by the Other access rows (single call site, line 833); Approved access iterates `bindings` and renders `binding.principalId ?? binding.principalType`, so the earlier "Approved access and Other access rows" was wrong. Split the Activity-tab detail by page: the list tab is `GrantHistoryPanel limit={200}` plus `AuditPanel`, the item tab is `GrantHistoryPanel ref={ref} limit={100}` with no audit panel. Narrowed the double-border note to the single `border-t-0` in the tree, the item Overview Share `Section` at line 598 overriding the `Section` default `border-t border-border/50 pt-4`. Clarified that `${chip.id}:${chip.projectId ?? ""}` is the agent-chip key; project chips key on `chip.id`.

## Related

- an internal note -- the store, service, broker, migration and agent-facing tools behind these pages
- [[routed-ui-state]] -- the general rule these routes follow: primary tab state in the path, secondary selectors in the query
- [[ui-density-and-page-conventions]] and an internal note -- the flat-row, toolbar-height and function-linked-colour conventions applied here
- an internal note -- `PageShell` and the Layout title/subtitle ownership split
- an internal note, [[projects]]
