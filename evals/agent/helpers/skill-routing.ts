import type { Trace, TraceCollector } from "player-one-test";

export function loadedSkillIndex(trace: Trace, skill: string): number {
  return trace.events.findIndex(
    (event) =>
      event.type === "tool_call" &&
      event.toolName === "skills_load" &&
      (event.toolArgs?.skill === skill ||
        (Array.isArray(event.toolArgs?.skills) && event.toolArgs.skills.includes(skill))),
  );
}

export async function waitForSkillLoad(
  collector: TraceCollector,
  skill: string,
  timeoutMs = 30_000,
): Promise<Trace> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = collector.getTrace();
    if (trace && loadedSkillIndex(trace, skill) >= 0) return trace;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const trace = collector.getTrace();
  const loadedSkills = trace?.events
    .filter((event) => event.type === "tool_call" && event.toolName === "skills_load")
    .flatMap((event) =>
      Array.isArray(event.toolArgs?.skills)
        ? event.toolArgs.skills
        : [event.toolArgs?.skill ?? "(missing skill argument)"],
    );
  throw new Error(
    `${skill} was not loaded. Loaded skills: ${JSON.stringify(loadedSkills ?? [])}. ` +
      `Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
}
