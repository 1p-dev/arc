import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const skillsDir = path.join(repoRoot, "runtime", "assets", "skills");

/**
 * Connecting a channel is two halves. The account teaches Player One how to talk to
 * the provider; the BINDING decides which agent answers on it and which Project
 * the resulting conversations are filed under.
 *
 * A connect skill that covers only the first half reads as complete and is not.
 * The agent finishes the flow, the bot replies, and the operator cannot find a
 * single conversation: inbound messages carry no Project, so the session lands
 * in Default rather than the agent's own Project, and an agent that is not a
 * member of Default has its chats nowhere the operator looks (#435).
 *
 * `telegram-connect` was the only one that covered it. Three others connected
 * an account and stopped, which is the same fault reachable three more ways.
 */
const CONNECT_SKILLS = [
  "telegram-connect",
  "slack-connect",
  "whatsapp-connect",
  "email-connect",
] as const;

function readSkill(name: string): string {
  const file = path.join(skillsDir, name, "SKILL.md");
  if (!existsSync(file)) {
    throw new Error(`connect skill is missing: ${name}`);
  }
  return readFileSync(file, "utf8");
}

describe("channel-connect skills cover routing and Project filing", () => {
  it.each(CONNECT_SKILLS)("%s says which agent answers", (name) => {
    const body = readSkill(name);
    expect(
      /binding/i.test(body),
      `${name} never mentions a binding, so a channel connected through it answers as the default agent`,
    ).toBe(true);
  });

  it.each(CONNECT_SKILLS)("%s says where the chats are filed", (name) => {
    const body = readSkill(name);
    expect(
      /projectId/.test(body),
      `${name} never mentions projectId, so conversations it creates file under Default and vanish from the agent's Project`,
    ).toBe(true);
  });

  it.each(CONNECT_SKILLS)("%s points at config-bindings rather than restating it", (name) => {
    const body = readSkill(name);
    expect(
      /config-bindings/.test(body),
      `${name} should name config-bindings for the match shapes and failure modes`,
    ).toBe(true);
  });

  it("heal-projects can diagnose a channel agent whose chats went missing", () => {
    const body = readFileSync(
      path.join(repoRoot, "runtime", "assets", "skill-data", "heal-projects", "SKILL.md"),
      "utf8",
    );
    // The repair is two-sided: move the stranded chats, and fix the binding
    // that stranded them. Only the first is a one-time fix.
    expect(/project_sessions/.test(body)).toBe(true);
    expect(/config-bindings/.test(body)).toBe(true);
  });
});
