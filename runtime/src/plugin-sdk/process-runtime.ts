// Public process helpers for plugins that spawn or probe local commands.

export * from "../process/exec.js";
// Ending a process with everything under it, for a plugin whose child starts
// processes of its own that outlive it (the acpx backend's queue owner).
export { endProcessTree } from "../process/kill-tree.js";
