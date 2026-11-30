// A sample CLIProxyAPI router's `models.list` answer (router plan v2, B-3), trimmed to the fields the pickers read.
// A test takes a fresh copy and changes only what its case needs.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelChoice, ModelRouterDeclaration } from "@/monitors/hooks";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "cliproxy-models-list-2026-11-30.json");

/** A fresh copy of the answer, every row connected (the capture ran without a credential). */
export function liveRouterModelsList(): { models: ModelChoice[]; routers: ModelRouterDeclaration[] } {
  const answer = JSON.parse(readFileSync(FIXTURE, "utf8")) as { models: ModelChoice[]; routers: ModelRouterDeclaration[] };
  return { models: answer.models.map((m) => ({ ...m, connected: true })), routers: answer.routers };
}
