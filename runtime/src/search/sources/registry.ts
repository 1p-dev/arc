/**
 * The source kinds `context_search` asks, in fan-out order. A new source is
 * one file under `kinds/` exporting a `SourceKind`, and one line here: the
 * plan, the run, the merge and both answers pick it up from its declaration.
 *
 * The order is the order the sources run in and the order raw mode lists
 * them, so a kind added here goes where its rows should sit among the rest.
 * Semantic sources keep the policy's order among themselves (`plan.ts`).
 */

import { agentsKind } from "./kinds/agents.js";
import { flowsKind } from "./kinds/flows.js";
import { foldProjectKind } from "./kinds/fold-project.js";
import { instanceIndexKind } from "./kinds/instance-index.js";
import { memoryKind } from "./kinds/memory.js";
import { skillsKind } from "./kinds/skills.js";
import { templatesKind } from "./kinds/templates.js";
import { toolsKind } from "./kinds/tools.js";
import { triggersKind } from "./kinds/triggers.js";
import type { SourceKind } from "./types.js";

export const SOURCE_KINDS: readonly SourceKind[] = [
  instanceIndexKind,
  skillsKind,
  toolsKind,
  flowsKind,
  triggersKind,
  templatesKind,
  agentsKind,
  memoryKind,
  foldProjectKind,
];
