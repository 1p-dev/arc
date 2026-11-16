/**
 * Seam 2 of the memory provider design: where a save goes
 * (private-repo/1p/plans/memory-space-providers/sections/05-two-seams-sources-and-saves.md).
 *
 * `save_memory` only routes. Its answer is the memory systems in use, each
 * once with how to save there, then each location the agent may save to, most
 * specific first, with what it holds, when to use it and its system. It takes
 * no note and writes nothing: each system saves with its own skill and tools.
 */

import type { MemorySystemScopePolicy } from "../knowledge/memory-system-access.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";

/** A memory system in use: where a location's save is made, and how. */
export type SaveSystem = {
  /** What a location refers to: "instance". */
  id: string;
  /** As people read it: "this instance's Memory Spaces". */
  name: string;
  /** It runs outside the instance, so what should not leave stays out of it. */
  outside: boolean;
  /** Its skill and tools, in one line. Said here and nowhere else. */
  how: string;
};

/** Why the caller may save to a location; the first that applies orders it. */
export type SaveReason =
  | { kind: "project" }
  | { kind: "inherited"; projectName: string; depth: number }
  | { kind: "primary" }
  | { kind: "global" }
  | { kind: "legacy" };

export type SaveLocation = {
  /** The slug the agent names. */
  space: string;
  /** The space's own summary: what it holds. Empty when it has none. */
  description: string;
  /** When to use it, and why it is offered to this agent now. */
  when: string;
  /** A `SaveSystem`'s id. */
  system: string;
  audience: MemorySystemRow["audience"];
  /** The reasons behind `when`, for a reader that words them its own way. */
  via: SaveReason[];
};

export type SaveRoute = { systems: SaveSystem[]; locations: SaveLocation[] };

export type SaveCaller = { agentId?: string };

/** What the route reads, handed to it so it stays a pure decision. */
export type RouteFacts = {
  /** Every registered Memory Space. */
  spaces: readonly MemorySystemRow[];
  /** The active project's and the global connections, by space; absent when
   *  they could not be read, which leaves primaries and legacy grants. */
  policies?: ReadonlyMap<string, MemorySystemScopePolicy>;
  /** The system that keeps a space. */
  systemOf: (space: MemorySystemRow) => SaveSystem;
  /** Memories connected from a memory account that the caller's project uses
   *  as "Use and update" and whose provider takes saves; already filtered by
   *  access, so the route only orders them. */
  memories?: readonly RouteMemory[];
};

/** A memory connected from a memory account, as a place a save may go. */
export type RouteMemory = {
  /** What the agent names it by. */
  space: string;
  /** What it holds. */
  description: string;
  system: SaveSystem;
  /** Connected to every project rather than to this one. */
  everyProject: boolean;
};
