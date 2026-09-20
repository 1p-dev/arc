/**
 * The Easy Rider contract: the one place that says what a companion is, what it
 * may be sent, and what it may call.
 *
 * Five gates decide whether a Rider verb reaches the user's computer, each
 * maintained separately, and every one of them used to carry its own copy of
 * these facts. A verb added in one place and forgotten in another does not read
 * as a missing allowlist entry: it reads as a Rider bug. Five of them were hit
 * one at a time in a week, ending with `node command not allowed: "screen.record"
 * is not in the allowlist for platform "win32"`.
 *
 * The gates, and the file that owns each:
 *
 * 1. connect schema -- `gateway/protocol/schema/frames.ts` (`ConnectParamsSchema`,
 *    compiled as `validateConnectParams`), which is closed to extra fields.
 * 2. node role methods -- `gateway/method-scopes.ts` and `gateway/role-policy.ts`.
 * 3. per-platform node commands -- `gateway/node-command-policy.ts`.
 * 4. exec host routing -- `agents/bash-tools.exec-host-routing.ts`.
 * 5. the Vault node guard -- `agents/bash-tools.exec-node-shell-vault.ts`.
 *
 * `gateway/rider-contract.test.ts` holds all five against this file, on every
 * desktop platform, and names the gate in each failure so the message says which
 * one to fix.
 *
 * The companion side of the same contract is `core/crates/mode/src/lib.rs` in the
 * easy-rider repository (`ADVERTISED_COMMANDS`, `ModeGate::required_mode`,
 * `CAP_VAULT_SUBSTITUTE`, `MODE_CAP_PREFIX`), pinned against a literal copy of
 * these lists by `core/crates/core/tests/contract.rs`. Both sides change
 * together: this file is not the gateway's private view of Rider, it is the
 * agreement.
 */

/**
 * The access modes, in the order the companion's connection page lists them,
 * lowest first (operator ruling 2026-09-07, `planning/easy-rider/PLAN.md`
 * section 6).
 *
 * Four choices, not five: Off, Observe only, Change things (`control` on the
 * wire) and Full access. There is no Advanced access mode any more. What a
 * connection may do is the ticks it carries rather than the name of a preset,
 * so Observe only and Change things both report their ticked tools in the
 * `rider.tool:` caps below, and the difference between them is which tools they
 * are allowed to offer.
 */
export const RIDER_MODES = ["off", "observe", "control", "full-access"] as const;
export type RiderMode = (typeof RIDER_MODES)[number];

/**
 * `rider.mode:advanced`, the checklist mode the four-choice picker replaced.
 *
 * A companion installed before this change still sends it, and it is read as
 * `control` with whatever `rider.tool:` caps it carries -- which is exactly
 * what Advanced access meant. It is deliberately not a mode: nothing may offer
 * it, label it or route on it. Delete it once the installed app is past this
 * change.
 */
export const RIDER_LEGACY_MODE_ALIASES = { advanced: "control" } as const satisfies Record<string, RiderMode>;

/**
 * The tools a connection can have ticked, in the order the picker and the
 * standing line render them.
 *
 * Every mode above Off says what it admits through these rather than by its
 * name, so the companion reports the ticked set as `rider.tool:screen`,
 * `rider.tool:act`, `rider.tool:shell` and `rider.tool:files`. Without them the
 * agent would read `Change things` and know nothing about what it may do, which
 * is exactly the guessing the standing line exists to stop.
 */
export const RIDER_TOOLS = ["screen", "act", "shell", "files"] as const;
export type RiderTool = (typeof RIDER_TOOLS)[number];
export const RIDER_TOOL_CAP_PREFIX = "rider.tool:";

/**
 * The verbs each tool covers, and the whole set of verbs a companion serves.
 *
 * By TOOL rather than by mode since the ruling of 2026-09-07: a tick is what
 * admits a verb, and the mode only says which ticks may be offered. Grouping
 * them by mode said that a verb belonged to one preset, which stopped being
 * true the moment a person could have Files ticked and Act not.
 *
 * `ui.snapshot` and `ui.verify` sit under `screen`, not `act`: they read the
 * screen through the accessibility tree and change nothing, so Observe only
 * admits them (same ruling; they moved from the acting set to the seeing set).
 *
 * `input.drag` is the one acting verb with no background route: a drawing, a
 * slider and anything on a canvas are pointer movement, which the accessibility
 * layer cannot describe and cannot deliver. It runs in the foreground or it
 * does not run, and the companion asks its owner first.
 *
 * The connect frame's `commands` cannot change while a connection is open, so a
 * companion advertises every verb whatever mode it is in and its local gate does
 * the refusing. The gateway allowlist therefore says only that a desktop
 * platform may be sent a verb at all, never that it will run.
 */
export const RIDER_VERBS_BY_TOOL = {
  screen: ["screen.displays", "screen.capture", "windows.list", "ui.snapshot", "ui.verify"],
  act: ["input.click", "input.type", "input.key", "input.scroll", "input.drag"],
  shell: ["shell.run", "shell.close"],
  files: ["fs.list", "fs.stat", "fs.read", "fs.write"],
} as const satisfies Record<RiderTool, readonly string[]>;

/**
 * The lowest mode that may offer each tool.
 *
 * Observe only shows the options that read, so it may offer `screen` and
 * `files`; Change things shows all four. Full access has every one of them on
 * with no ticks to read. The roots themselves live on the companion and it
 * enforces them; the gateway only ever learns which folders were granted, from
 * the caps below.
 */
export const RIDER_LOWEST_MODE_BY_TOOL = {
  screen: "observe",
  act: "control",
  shell: "control",
  files: "observe",
} as const satisfies Record<RiderTool, RiderMode>;

/**
 * The one verb of a tool its lowest mode does NOT admit.
 *
 * A folder granted read-write in Change things is read-only while Observe only
 * is chosen -- no read/write choice is even offered there -- so `fs.write` is
 * refused with `RIDER_MODE_REFUSED` naming Change things while the other three
 * Files verbs are admitted.
 */
export const RIDER_VERBS_NEEDING_CONTROL = ["fs.write"] as const;

/** Where each mode sits on the ladder; `RIDER_MODES` is in ascending order. */
export function riderModeRank(mode: RiderMode): number {
  return RIDER_MODES.indexOf(mode);
}

/** Whether a mode may offer a tool at all, before anybody ticks anything. */
export function riderModeOffersTool(mode: RiderMode, tool: RiderTool): boolean {
  return riderModeRank(mode) >= riderModeRank(RIDER_LOWEST_MODE_BY_TOOL[tool]);
}

/**
 * The tools each mode may offer, which is the picker's own table: Off nothing,
 * Observe only the two that read, Change things and Full access all four.
 *
 * Derived rather than written out a second time, so the ladder above is the one
 * place that decides it.
 */
function toolsOfferedBy(mode: RiderMode): readonly RiderTool[] {
  return RIDER_TOOLS.filter((tool) => riderModeOffersTool(mode, tool));
}

export const RIDER_TOOLS_BY_MODE: Record<RiderMode, readonly RiderTool[]> = {
  off: toolsOfferedBy("off"),
  observe: toolsOfferedBy("observe"),
  control: toolsOfferedBy("control"),
  "full-access": toolsOfferedBy("full-access"),
};

/** The tool a verb belongs to, or undefined when no companion serves it. */
export function riderToolForVerb(verb: string): RiderTool | undefined {
  return RIDER_TOOLS.find((tool) => (RIDER_VERBS_BY_TOOL[tool] as readonly string[]).includes(verb));
}

/**
 * The lowest mode that can admit a verb: what a refusal says the owner needs.
 *
 * "Can" rather than "does": above Off the tick decides, and an unticked box is
 * a different refusal (`RIDER_TOOL_NOT_GRANTED`) with a different remedy.
 */
export function riderLowestModeForVerb(verb: string): RiderMode | undefined {
  const tool = riderToolForVerb(verb);
  if (!tool) {
    return undefined;
  }
  return (RIDER_VERBS_NEEDING_CONTROL as readonly string[]).includes(verb)
    ? "control"
    : RIDER_LOWEST_MODE_BY_TOOL[tool];
}

/**
 * Every verb a companion serves. This is what its connect frame advertises, and
 * what the gateway's per-platform allowlist must carry on a desktop.
 */
export const RIDER_VERBS = [
  ...RIDER_VERBS_BY_TOOL.screen,
  ...RIDER_VERBS_BY_TOOL.act,
  ...RIDER_VERBS_BY_TOOL.shell,
  ...RIDER_VERBS_BY_TOOL.files,
] as const;

/** The capability that admits Vault substitution on the companion. */
export const RIDER_VAULT_SUBSTITUTE_CAP = "vault.substitute";

/**
 * The mode rides in `caps` because the connect schema is closed to extra fields
 * and there is no node metadata method: `rider.mode:full-access`.
 */
export const RIDER_MODE_CAP_PREFIX = "rider.mode:";

/**
 * The shell a command would land in, as `rider.shell:PowerShell 7`.
 *
 * The last clause of the standing line, and the reason it is a capability
 * rather than a field is the reason the mode is: the connect frame is closed to
 * extra fields. The companion sends the product's name (`PowerShell 7`,
 * `Windows PowerShell`, or the unix shell's own name), never the executable, so
 * the model knows which syntax it is writing before it writes any. No version
 * for a unix shell: at connect no session has run and nothing has asked one for
 * its version, and a guessed number in this line would be worse than none.
 *
 * A companion that names no shell renders without the clause. That is not the
 * same as a computer with no shell -- it is a companion that did not say -- and
 * only a run finds out which.
 *
 * The companion's half is `SHELL_CAP_PREFIX` in
 * `core/crates/shell/src/discovery.rs`, advertised from the caps provider in
 * `core/crates/ffi/src/config.rs`. Until 2026-09-10 the gateway read this
 * capability and no companion had ever sent one, so the clause was missing on
 * every platform; it was reported as a macOS defect because the Mac was the
 * first place anybody compared the line against the plan.
 */
export const RIDER_SHELL_CAP_PREFIX = "rider.shell:";

/**
 * A granted folder, as `rider.files:<r|rw>:<folder name>`.
 *
 * The companion advertises its grants so the standing line can read
 * `files (Documents rw, Projects r)` without a round trip. The name is the
 * folder's display name, never its path: the path is the person's own directory
 * layout and belongs on their computer, and the gateway has no use for it.
 * Every grant is `r` while Observe only is chosen, whatever the person set on
 * the folder for Change things.
 *
 * These caps are informational, like the mode. The companion resolves every
 * path to its real location and checks it against the roots itself, and its
 * refusal is the authoritative answer when the caps and reality disagree.
 */
export const RIDER_FILES_CAP_PREFIX = "rider.files:";

/**
 * Full access's whole-machine reach, as `rider.files.all:rw` and no folder
 * token at all.
 *
 * Full access is every folder the person's account can open, read-write, and
 * that is a state rather than a list: on Windows it is several drive letters
 * plus whatever UNC paths the account reaches, and it changes while the
 * connection is open. The companion's saved grants are a view it puts back on
 * the way out, never a limit while Full access is chosen
 * (`planning/easy-rider/FULL-ACCESS.md`, settled 2026-09-17 on a beta tester's
 * Mac; Rider 0b070fe).
 *
 * A SIBLING of `RIDER_FILES_CAP_PREFIX` rather than a value under it, and the
 * `.` where the older prefix has a `:` is the whole mechanism:
 * `"rider.files.all:rw".startsWith("rider.files:")` is false, so a gateway that
 * knows only the older prefix ignores this outright instead of rendering a
 * folder called "everything" that an agent would then plan paths inside.
 *
 * Informational like the grants: the companion resolves every path and its own
 * refusal is the authoritative answer. `rw` is the only value sent today, and
 * `r` parses for the same reason `RIDER_FILE_ACCESS` has two members.
 */
export const RIDER_FILES_ALL_CAP_PREFIX = "rider.files.all:";
export const RIDER_FILE_ACCESS = ["r", "rw"] as const;
export type RiderFileAccess = (typeof RIDER_FILE_ACCESS)[number];

/** What a companion declares itself to be. It cannot ask to be anything else. */
export const RIDER_CLIENT = {
  id: "node-host",
  mode: "node",
  role: "node",
} as const;

/**
 * The gateway methods a companion calls, so the node role must allow them.
 *
 * Enumerated from the Rider core's own request sites: `node.invoke.result`
 * (`core/crates/gateway/src/handle.rs`), `node.event`
 * (`core/crates/dispatch/src/events.rs`) and `instance.overview`
 * (`core/crates/instance/src/tracker.rs`, which draws the Connections page).
 * `connect` is the handshake rather than a method and is not role-checked here.
 *
 * `instance.overview` is dual-role, not node-only: the web client calls it as an
 * operator for the same header. Anything a companion needs must be in one of
 * those two sets, never in the operator-only remainder.
 */
export const RIDER_GATEWAY_METHODS = [
  "node.invoke.result",
  "node.event",
  "instance.overview",
  "node.unpair.self",
] as const;

/**
 * What `tools.exec.nodeHost` means when nobody has set it.
 *
 * Gate 4's half of the agreement: an explicit `host: "node"` reaches the user's
 * own computer whatever `tools.exec.host` is, because a paired Easy Rider
 * computer is their opt-in and its local access-mode gate is the boundary. It
 * lives here rather than as a `??` at the one call site so the contract test
 * asserts the DEFAULT admits the node, not a policy someone handed it.
 */
export type RiderNodeHostPolicy = "allow" | "deny";
export const RIDER_DEFAULT_NODE_HOST_POLICY: RiderNodeHostPolicy = "allow";

/**
 * The platforms a companion runs on, in the node command policy's own spelling.
 *
 * Phones and unknown metadata are deliberately not here: a node whose platform
 * the gateway cannot place gets no host exec defaults.
 */
export const RIDER_DESKTOP_PLATFORMS = ["windows", "macos", "linux"] as const;
export type RiderDesktopPlatform = (typeof RIDER_DESKTOP_PLATFORMS)[number];

/**
 * What each desktop platform calls itself in the connect frame.
 *
 * The companion reports `process.platform`'s spelling on purpose (its
 * `default_platform()` maps macOS to `darwin` and Windows to `win32`), because a
 * device that re-signs under a different platform string fails signature
 * verification.
 */
export const RIDER_DESKTOP_PLATFORM_WIRE_NAMES = {
  windows: "win32",
  macos: "darwin",
  linux: "linux",
} as const satisfies Record<RiderDesktopPlatform, string>;

/* ------------------------------------------------------------------------- *
 * The browser surface.
 *
 * Everything below belongs to the Easy Rider browser extension, which is a
 * Rider companion whose computer is a browser (operator ruling 2026-09-17,
 * `planning/easy-rider/EXTENSION.md`, "Ruling and design for stage 4"). It is
 * kept in one block rather than threaded through the tables above so that the
 * desktop contract stays readable as the single thing it has always been, and
 * so a change to one surface does not land in the middle of the other's.
 * ------------------------------------------------------------------------- */

/**
 * What kind of thing a Rider connection is driving.
 *
 * A desktop companion drives a computer; the browser extension drives the
 * person's own signed-in browser. They share the connection, the ladder and the
 * refusals, and differ in what they can offer -- a browser has no shell and no
 * files -- so every table below is read through one of these.
 */
export const RIDER_SURFACES = ["desktop", "browser"] as const;
export type RiderSurface = (typeof RIDER_SURFACES)[number];

/**
 * `rider.surface:browser`, the capability that says a node is a person's own
 * browser rather than a computer.
 *
 * It rides in `caps` for the reason the mode does: the connect frame is closed
 * to extra fields. Only the browser announces itself. A companion built before
 * this capability existed sends nothing, and silence is a desktop -- which is
 * what every Rider node has been until now, so reading it that way keeps every
 * installed companion exactly where it was.
 */
export const RIDER_SURFACE_CAP_PREFIX = "rider.surface:";
export const RIDER_DEFAULT_SURFACE: RiderSurface = "desktop";

/**
 * The surface a node declares, defaulting to a desktop.
 *
 * This reader sits with the vocabulary rather than in `rider-mode.ts` because
 * it is what the two browser-node resolvers import, and they must not each grow
 * their own copy: they are already two hand-kept copies of the same selection
 * rule, which is the class of bug this file exists to end.
 */
export function readRiderSurfaceFromCaps(caps: readonly string[] | undefined): RiderSurface {
  if (!Array.isArray(caps)) {
    return RIDER_DEFAULT_SURFACE;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_SURFACE_CAP_PREFIX)) {
      continue;
    }
    const named = cap.slice(RIDER_SURFACE_CAP_PREFIX.length).trim().toLowerCase();
    const surface = RIDER_SURFACES.find((candidate) => candidate === named);
    if (surface) {
      return surface;
    }
  }
  return RIDER_DEFAULT_SURFACE;
}

/**
 * Is this node a person's own browser?
 *
 * The one question both browser-node resolvers ask before they choose a node
 * for an untargeted browser call: `agents/tools/browser-tool.ts` for the agent's
 * `browser` tool, and `gateway/server-methods/browser.ts` for `browser.request`
 * (which is what the CLI's browser commands call). The answer comes from the
 * capability alone, never from the display name or the platform, because the
 * extension reports `win32`/`darwin`/`linux` exactly as a companion does and a
 * name is whatever the person's browser calls itself.
 *
 * The rule it serves: `gateway.nodes.browser.mode` defaults to `auto`, and both
 * resolvers hand every untargeted call to the one browser-capable node when
 * there is exactly one. Left alone, installing the extension would silently
 * move every agent's browsing into the person's signed-in browser. So a browser
 * surface is skipped by the automatic choice.
 *
 * With one exception, and it is the whole point of the capability rather than a
 * hole in it: the chat a person has open in that browser's own side panel. The
 * tool's resolver asks `browser/rider-browser-choice.ts` first, and that module
 * is the only place the exception lives. `browser.request` has no chat and keeps
 * the rule whole. Naming a node (`node=<id|name>`) or a configured
 * `gateway.nodes.browser.node` still reaches a browser from either, as before.
 */
export function isRiderBrowserSurfaceNode(node: { caps?: readonly string[] } | undefined): boolean {
  return readRiderSurfaceFromCaps(node?.caps) === "browser";
}

/**
 * The browser's access ladder: the companions' ladder cut to what a browser has.
 *
 * Three choices, not four. There is no Full access, because a browser has no
 * shell and no files, so the mode that means "everything is on and there is
 * nothing to tick" has nothing to turn on. The wire spellings are the
 * companions' own -- `control` is still what Change things sends -- so one
 * reader serves both surfaces and a refusal reads the same on either.
 */
export const RIDER_BROWSER_MODES = ["off", "observe", "control"] as const;
export type RiderBrowserMode = (typeof RIDER_BROWSER_MODES)[number];

export const RIDER_MODES_BY_SURFACE = {
  desktop: RIDER_MODES,
  browser: RIDER_BROWSER_MODES,
} as const satisfies Record<RiderSurface, readonly RiderMode[]>;

/**
 * The browser's three ticks, in the order the panel and the standing line
 * render them: **See the page**, **Act on the page** and **Open and close
 * tabs**.
 *
 * `page` is the browser's `screen`: the outline of the page, a screenshot, and
 * which tab it is. `act` is the same word the desktop uses and means the same
 * kind of thing one surface further in -- click, type, keys, navigate -- so it
 * is deliberately not renamed.
 *
 * `tabs` is the operator's ruling of 2026-09-20: opening, closing and
 * switching tabs is allowed, and it is a tick in the Change things list rather
 * than a prompt of its own. It is off by default, the way Run commands is on a
 * computer, because a tab Easy closes is gone and what was typed into it goes
 * with it. It grants no reading and no acting by itself: those are the two
 * ticks above, and the person is still asked before a page is used.
 */
export const RIDER_BROWSER_TOOLS = ["page", "act", "tabs"] as const;
export type RiderBrowserTool = (typeof RIDER_BROWSER_TOOLS)[number];

/** Every tick either surface has. A cap may name one; the surface says which. */
export type RiderSurfaceTool = RiderTool | RiderBrowserTool;

/**
 * Which ticks belong to which surface, and the reason `rider.tool:` caps are
 * read through the surface rather than against one flat list.
 *
 * It is what refuses a browser node offering `shell` and a desktop node
 * offering `page`, in one place and in both directions: a tick a surface does
 * not have is dropped when its caps are read, so nothing downstream -- the
 * standing line, `nodes devices`, the shell pre-check -- ever sees it.
 */
export const RIDER_TOOLS_BY_SURFACE = {
  desktop: RIDER_TOOLS,
  browser: RIDER_BROWSER_TOOLS,
} as const satisfies Record<RiderSurface, readonly RiderSurfaceTool[]>;

/**
 * The lowest mode that may offer each browser tick.
 *
 * Seeing the page reads and changes nothing, so Observe only offers it; acting
 * needs Change things, and so does moving a person's tabs about. Acting implies
 * seeing, which falls out of the ladder rather than being written down twice.
 * `tabs` sits beside `act` rather than under it: they are independent ticks of
 * the same mode, so a person may allow one without the other.
 */
export const RIDER_BROWSER_LOWEST_MODE_BY_TOOL = {
  page: "observe",
  act: "control",
  tabs: "control",
} as const satisfies Record<RiderBrowserTool, RiderMode>;

function browserToolsOfferedBy(mode: RiderMode): readonly RiderBrowserTool[] {
  return RIDER_BROWSER_TOOLS.filter(
    (tool) => riderModeRank(mode) >= riderModeRank(RIDER_BROWSER_LOWEST_MODE_BY_TOOL[tool]),
  );
}

/** The browser panel's own table, derived so the ladder above decides it. */
export const RIDER_BROWSER_TOOLS_BY_MODE: Record<RiderBrowserMode, readonly RiderBrowserTool[]> = {
  off: browserToolsOfferedBy("off"),
  observe: browserToolsOfferedBy("observe"),
  control: browserToolsOfferedBy("control"),
};

/**
 * The whole browser route contract in one verb: a snapshot, a click, a
 * screenshot, carried to the extension's own Playwright.
 *
 * `NODE_BROWSER_PROXY_COMMAND` in `infra/node-commands.ts` is this same verb,
 * read from here. A headless node host answers it too, which is why that name
 * stays where its callers already look for it.
 */
export const RIDER_BROWSER_PROXY_VERB = "browser.proxy";

/**
 * Raw Chrome DevTools Protocol frames, to and from the tab the extension
 * attached (operator ruling 2026-09-20, `planning/easy-rider/EXTENSION.md`).
 *
 * The relay is the platform's shape for a person's own browser: the extension
 * carries the FULL protocol, and Easy's own Playwright dials a CDP endpoint the
 * runtime serves over this verb (`browser/cdp-relay/`). So an agent working in
 * somebody's browser has the power it has on a managed one, with nothing cut
 * down, and nothing of the browser layer is rewritten to get it.
 *
 * Three actions, and the wire shapes are in `browser/cdp-relay/contract.ts`:
 *
 * - `{action: "attach", tabId?}` -> `{targetId, sessionId, url, title, browser}`.
 *   Attaching is what raises Chrome's debugging banner, so it is what passes
 *   the extension's consent, never-capture and access gates: expect a refusal
 *   with a `RIDER_` code and surface it as itself.
 * - `{action: "send", message}` -> `{message}`, one raw CDP frame each way.
 * - `{action: "detach"}` -> `{ok: true}`.
 *
 * Events come the other way as the node event `RIDER_CDP_EVENT`, one frame per
 * event. A headless node host does NOT serve this verb: it already has a real
 * CDP endpoint of its own, and the relay exists for the browser that has none.
 */
export const RIDER_BROWSER_CDP_VERB = "browser.cdp";

/**
 * The node event that carries one CDP event frame up from a person's browser.
 *
 * Named here with the verb it belongs to, because the two halves of a relay are
 * one agreement: a command travels as `browser.cdp` and an event travels as
 * this, and changing either without the other silences half the protocol.
 */
export const RIDER_CDP_EVENT = "rider.cdp.event";

/**
 * Every verb a browser surface serves.
 *
 * Unlike the desktop's verbs these are not a partition of the ticks, and they
 * cannot be: `browser.proxy` carries the runtime's whole browser route contract
 * (`browser/routes/`) and it is the ROUTE -- a snapshot or a click -- that says
 * which tick applies, while `browser.cdp` carries the protocol itself and it is
 * the ATTACHMENT that is consented to. So the tick gate for a browser runs in
 * the extension's own dispatcher, exactly as the companion's gate runs on
 * verbs, and the gateway's per-platform allowlist only ever says that these may
 * be sent at all.
 */
export const RIDER_BROWSER_VERBS = [RIDER_BROWSER_PROXY_VERB, RIDER_BROWSER_CDP_VERB] as const;

/**
 * What the browser declares itself to be, and what it does not.
 *
 * The identity is the companions' own: `RIDER_CLIENT` (client id `node-host`,
 * mode and role `node`) and `RIDER_DESKTOP_PLATFORM_WIRE_NAMES` for the
 * platform, taken from the user-agent hints in `process.platform`'s spelling.
 * Reusing the desktop platform table is the point rather than an accident: the
 * gateway allowlists `browser.proxy` for desktop platforms only, so a browser
 * on ChromeOS is refused at that gate and told why.
 *
 * It sends no `machineId` and no `hardware`. An extension can read neither, and
 * a value every install of it would share is worse than none: `machineId` exists
 * to say two rows are one machine, and a constant would say every browser in the
 * fleet is the same one.
 */
export const RIDER_BROWSER_ABSENT_CLIENT_FIELDS = ["machineId", "hardware"] as const;
