export const NODE_SYSTEM_RUN_COMMANDS = ["system.run.prepare", "system.run", "system.which"] as const;

/**
 * The Easy Rider companion's persistent-shell verbs.
 *
 * Separate from `system.run` on purpose: `system.run` is one detached process
 * per call on a headless node host, and these two are a shell process that
 * lives across calls on a person's own computer. A node is only ever sent one
 * of the two, because the exec tool picks the path from what the node declares.
 */
export const NODE_SHELL_COMMANDS = ["shell.run", "shell.close"] as const;

/**
 * The Easy Rider companion's Observe verbs: what is on the screen, read-only.
 * The companion's own mode gate decides whether they are admissible at the
 * moment of dispatch (Off admits nothing); the gateway allowlist only says a
 * desktop platform may be sent them at all.
 */
export const NODE_OBSERVE_COMMANDS = ["screen.displays", "screen.capture", "windows.list"] as const;

export const NODE_SHELL_RUN_COMMAND = "shell.run";
export const NODE_SHELL_CLOSE_COMMAND = "shell.close";

export const NODE_SYSTEM_NOTIFY_COMMAND = "system.notify";
export const NODE_BROWSER_PROXY_COMMAND = "browser.proxy";

export const NODE_EXEC_APPROVALS_COMMANDS = ["system.execApprovals.get", "system.execApprovals.set"] as const;
