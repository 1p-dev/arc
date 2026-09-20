import { RIDER_BROWSER_CDP_VERB, RIDER_BROWSER_PROXY_VERB, RIDER_VERBS_BY_TOOL } from "./rider-contract.js";

export const NODE_SYSTEM_RUN_COMMANDS = ["system.run.prepare", "system.run", "system.which"] as const;

/**
 * The Easy Rider companion's persistent-shell verbs.
 *
 * Separate from `system.run` on purpose: `system.run` is one detached process
 * per call on a headless node host, and these two are a shell process that
 * lives across calls on a person's own computer. A node is only ever sent one
 * of the two, because the exec tool picks the path from what the node declares.
 *
 * Owned by `rider-contract.ts`, which the companion's own list is pinned
 * against: these are the verbs the Run commands tool covers.
 */
export const NODE_SHELL_COMMANDS = RIDER_VERBS_BY_TOOL.shell;

/**
 * The Easy Rider companion's seeing verbs: what is on the screen, read-only.
 * The companion's own mode gate decides whether they are admissible at the
 * moment of dispatch (Off admits nothing, and See the screen has to be ticked);
 * the gateway allowlist only says a desktop platform may be sent them at all.
 *
 * Owned by `rider-contract.ts`, as above: they are the See the screen tool,
 * which is the lot Observe only can admit.
 */
export const NODE_OBSERVE_COMMANDS = RIDER_VERBS_BY_TOOL.screen;

export const NODE_SHELL_RUN_COMMAND = "shell.run";
export const NODE_SHELL_CLOSE_COMMAND = "shell.close";

export const NODE_SYSTEM_NOTIFY_COMMAND = "system.notify";
/**
 * The browser proxy verb, owned by `rider-contract.ts` because it is also one
 * of the two verbs the Easy Rider browser surface serves. A headless node host
 * answers the same verb, so this name stays where its callers already look for
 * it.
 */
export const NODE_BROWSER_PROXY_COMMAND = RIDER_BROWSER_PROXY_VERB;

/**
 * The raw DevTools Protocol relay verb, owned by `rider-contract.ts` for the
 * same reason. Only a person's own browser serves it: a headless node host has
 * a real CDP endpoint already and needs no relay to reach one.
 */
export const NODE_BROWSER_CDP_COMMAND = RIDER_BROWSER_CDP_VERB;

export const NODE_EXEC_APPROVALS_COMMANDS = ["system.execApprovals.get", "system.execApprovals.set"] as const;
