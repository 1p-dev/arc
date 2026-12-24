import { giveUpUndeliveredGrant as giveUpImpl } from "./undelivered-grant.js";

type GiveUp = typeof import("./undelivered-grant.js").giveUpUndeliveredGrant;

/**
 * Loaded when the input queue gives a lock's grant up: the lock service brings the plugin runtime with it, which the
 * queue's importers should not load.
 */
export function giveUpUndeliveredGrant(...args: Parameters<GiveUp>): ReturnType<GiveUp> {
  return giveUpImpl(...args);
}
