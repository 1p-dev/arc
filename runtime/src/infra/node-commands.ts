import { SIDEKICK_BROWSER_CDP_VERB, SIDEKICK_BROWSER_PROXY_VERB, SIDEKICK_VERBS_BY_TOOL } from "./sidekick-contract.js";

export const NODE_SYSTEM_RUN_COMMANDS = ["system.run.prepare", "system.run", "system.which"] as const;

/**
 * The Sidekick companion's persistent-shell verbs.
 *
 * Separate from `system.run` on purpose: `system.run` is one detached process
 * per call on a headless node host, and these two are a shell process that
 * lives across calls on a person's own computer. A node is only ever sent one
 * of the two, because the exec tool picks the path from what the node declares.
 *
 * Owned by `sidekick-contract.ts`, which the companion's own list is pinned
 * against: these are the verbs the Run commands tool covers.
 */
export const NODE_SHELL_COMMANDS = SIDEKICK_VERBS_BY_TOOL.shell;

/**
 * The Sidekick companion's seeing verbs: what is on the screen, read-only.
 * The companion's own mode gate decides whether they are admissible at the
 * moment of dispatch (Off admits nothing, and See the screen has to be ticked);
 * the gateway allowlist only says a desktop platform may be sent them at all.
 *
 * Owned by `sidekick-contract.ts`, as above: they are the See the screen tool,
 * which is the lot Observe only can admit.
 */
export const NODE_OBSERVE_COMMANDS = SIDEKICK_VERBS_BY_TOOL.screen;

export const NODE_SHELL_RUN_COMMAND = "shell.run";
export const NODE_SHELL_CLOSE_COMMAND = "shell.close";

export const NODE_SYSTEM_NOTIFY_COMMAND = "system.notify";
/**
 * The browser proxy verb, owned by `sidekick-contract.ts` because it is also one
 * of the two verbs the Sidekick browser surface serves. A headless node host
 * answers the same verb, so this name stays where its callers already look for
 * it.
 */
export const NODE_BROWSER_PROXY_COMMAND = SIDEKICK_BROWSER_PROXY_VERB;

/**
 * The raw DevTools Protocol relay verb, owned by `sidekick-contract.ts` for the
 * same reason. Only a person's own browser serves it: a headless node host has
 * a real CDP endpoint already and needs no relay to reach one.
 */
export const NODE_BROWSER_CDP_COMMAND = SIDEKICK_BROWSER_CDP_VERB;

export const NODE_EXEC_APPROVALS_COMMANDS = ["system.execApprovals.get", "system.execApprovals.set"] as const;
