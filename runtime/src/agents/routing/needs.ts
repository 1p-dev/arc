/**
 * The background jobs that ask the Model Router for a need without saying so.
 *
 * A job that is not the chat itself runs on a model picked for what it needs
 * (`cheap` or `fast`, catalog/curated-models.ts), not on the chat's model. Most
 * callers pass `need` on the routing context they build. These jobs reach the
 * router through paths that already carry a surface or a scope and no more, so
 * the router reads their need from this table: an OpenAI-compatible request
 * from Fold, a chat title, a summarise_file chunk summary. The operator ruled
 * each one (2026-09-25: "fold -cheap, titles cheap, summaries cheap").
 *
 * An operator rule that matches the job still wins: the need tier sits below
 * the rules. Every job here runs on a session of its own (a throwaway session
 * per Fold request, no session at all for a title, a hidden task session per
 * chunk), so no chat's pinned model reaches it.
 */

import type { RankedModelNeed } from "../../catalog/curated-models.js";
import type { RoutingContext } from "./providers.js";

/** The run scope a chat title declares (the titler, and the Telegram DM topic label: the same job). */
export const AUTO_TITLE_ROUTING_SCOPE = "auto-title";

/** The run scope summarise_file's chunk summaries declare, so their need and any operator rule can find them. */
export const SUMMARISE_FILE_ROUTING_SCOPE = "summarise-file";

/** One job the table names: the surface or the scope it arrives with, and its need. */
export type BuiltInNeed = {
  need: RankedModelNeed;
  surface?: string;
  scope?: string;
  /** What the job is, for the reader and the tests. */
  job: string;
};

export const BUILT_IN_NEEDS: readonly BuiltInNeed[] = [
  { surface: "fold", need: "cheap", job: "Fold's file summaries (the OpenAI-compatible endpoint, as passthrough)" },
  { scope: AUTO_TITLE_ROUTING_SCOPE, need: "cheap", job: "chat titles and the Telegram DM topic label" },
  { scope: SUMMARISE_FILE_ROUTING_SCOPE, need: "cheap", job: "summarise_file's chunk summaries" },
];

/** The need a run asks for when its caller named none: the table's, by surface or scope, else none. */
export function builtInNeed(ctx: Pick<RoutingContext, "surface" | "scope">): RankedModelNeed | undefined {
  const surface = ctx.surface?.trim().toLowerCase();
  const scope = ctx.scope?.trim().toLowerCase();
  return BUILT_IN_NEEDS.find(
    (entry) =>
      (entry.surface !== undefined && entry.surface === surface) ||
      (entry.scope !== undefined && entry.scope === scope),
  )?.need;
}
