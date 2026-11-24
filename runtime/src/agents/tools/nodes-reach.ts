/**
 * Which `nodes` calls reach the paired computer, and so ask the inside rule (`insideTurnDrives`, through
 * `OperatorDeviceTurn.byInsideRule`): every one but an allow-list of harmless actions (the trust manager's ruling,
 * 24 Nov 2026, 08:28). Running, invoking and input reach it, and so does reading its screen, camera, location, files
 * or notifications: the paired computer is the operator's, with full access. Only listing the nodes and their status
 * returns nothing from the device. An action this list does not name, a new one included, reaches it: fail closed.
 * Its own module so the tool set asks it without loading the nodes tool.
 */
const NODES_ACTIONS_THAT_DO_NOT_REACH_THE_COMPUTER: ReadonlySet<string> = new Set(["status", "devices"]);

/** Pure. Whether a `nodes` call reaches the paired computer; a call that names no action, or an unknown one, does. */
export function nodesCallReachesComputer(params: unknown): boolean {
  const action = typeof params === "object" && params !== null ? (params as { action?: unknown }).action : undefined;
  return typeof action !== "string" || !NODES_ACTIONS_THAT_DO_NOT_REACH_THE_COMPUTER.has(action.trim());
}
