export const enum CommandLane {
  Main = "main",
  Cron = "cron",
  Engram = "engram",
  Subagent = "subagent",
  Nested = "nested",
  /** Turns of a public link's visitors, so strangers queue against one another and never against `main`. */
  Open = "a2a-open",
}
