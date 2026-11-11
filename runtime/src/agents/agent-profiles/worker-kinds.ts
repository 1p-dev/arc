/**
 * The kinds of worker: the `worker` profile plus one domain. A kind adds
 * nano-skills ahead of the security layer and its domain skills after it, and
 * may carry hints that nothing force-loaded already names.
 *
 * A worker's kind is stored beside its profile (`store.ts`). For an agent
 * nobody chose one for, it is still worked out from the agent's id and card,
 * as before profiles existed (`guessWorkerKind` in guess.ts).
 */

import { COMMON_HINTS, NANO_BASELINE, NANO_CONFIG, NANO_WORKER, SECURITY } from "./layers.js";

type WorkerKind = {
  /** Nano-skills between the worker layer and the security layer. */
  readonly extraNano: readonly string[];
  /** Domain skills after the security layer. */
  readonly domainSkills: readonly string[];
  /** Hinted skills, each one that nothing force-loaded already names. */
  readonly hints: readonly string[];
};

const NO_EXTRAS = { extraNano: [], domainSkills: [], hints: [] } as const satisfies WorkerKind;

/** In the order the role tables list them. */
export const WORKER_KINDS = {
  coder: { ...NO_EXTRAS, domainSkills: ["job-worker-code"] },
  // editing-documents is found by context_search.
  writer: { ...NO_EXTRAS, domainSkills: ["job-worker-writing"] },
  designer: { ...NO_EXTRAS, domainSkills: ["job-worker-creative"], hints: ["laws-of-ux"] },
  researcher: { ...NO_EXTRAS, domainSkills: ["job-worker-research"] },
  sysadmin: { ...NO_EXTRAS, extraNano: [...NANO_CONFIG, "nano-services"], domainSkills: ["job-worker-sysadmin"] },
  // job-debugger is the debugger's force-loaded core.
  debugger: { ...NO_EXTRAS, domainSkills: ["job-debugger"] },
  // The catch-all worker shape: the literal agent named "general" on every
  // install plus any Forge agent that did not match a more specific role.
  general: NO_EXTRAS,
  // flowdown-compiler-system is force-loaded for this kind, so it is not
  // hinted, and it names flowdown-compile-coordinator itself.
  "flowdown-compiler": {
    ...NO_EXTRAS,
    domainSkills: ["flowdown-compiler-system"],
    hints: [
      "flowdown",
      "flow-router",
      "flowdown-tools",
      "provider-setup",
      "trigger-debugging",
      "engineering-backend-architect",
      "engineering-database-optimizer",
      ...COMMON_HINTS,
    ],
  },
} as const satisfies Record<string, WorkerKind>;

export type WorkerKindId = keyof typeof WORKER_KINDS;

export const WORKER_KIND_IDS = Object.keys(WORKER_KINDS) as WorkerKindId[];

export function isWorkerKindId(value: unknown): value is WorkerKindId {
  return typeof value === "string" && Object.hasOwn(WORKER_KINDS, value);
}

/** A worker kind's force-loaded skills, in prompt order. */
export function workerKindForceLoadedSkills(kind: WorkerKindId): string[] {
  const { extraNano, domainSkills } = WORKER_KINDS[kind];
  return [...NANO_BASELINE, ...NANO_WORKER, ...extraNano, ...SECURITY, ...domainSkills];
}

/** A worker kind's hinted skills. */
export function workerKindHintedSkills(kind: WorkerKindId): string[] {
  return [...WORKER_KINDS[kind].hints];
}
