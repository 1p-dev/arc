/**
 * The email sends the skills show (`email-send`, `channel-email`) are calls the `oc_message` tool accepts. Both once
 * showed the recipient as `to`, which the tool refuses ("Use `target` instead of `to`/`channelId`."), and email-send (then gmail-send)
 * said the opposite outright, so an agent that followed it failed its first send.
 *
 * When this fails, the skill is what is wrong: change its example to match the tool, never the other way round.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyTargetToParams } from "../../infra/outbound/channel-target.js";

const skill = (name: string) =>
  fs.readFileSync(fileURLToPath(new URL(`../../../assets/skills/${name}/SKILL.md`, import.meta.url)), "utf8");

/** Each `oc_message({ ... channel: "email" ... })` example in a skill, as the string fields it passes. */
function emailSends(text: string): Record<string, string>[] {
  return [...text.matchAll(/oc_message\(\{([\s\S]*?)\}\)/g)]
    .map((match) =>
      Object.fromEntries([...(match[1] ?? "").matchAll(/(\w+):\s*"([^"]*)"/g)].map((field) => [field[1], field[2]])),
    )
    .filter((args) => args.channel === "email");
}

describe("the email sends the skills show", () => {
  for (const name of ["email-send", "channel-email"]) {
    it(`${name}: names the recipient in target, and the tool takes it`, () => {
      const sends = emailSends(skill(name));
      expect(sends.length, name).toBeGreaterThan(0);
      for (const args of sends) {
        expect(args.target, name).toBeTruthy();
        const params = { action: args.action ?? "send", args: { ...args } as Record<string, unknown> };
        expect(() => applyTargetToParams(params)).not.toThrow();
        expect(params.args.to).toBe(args.target);
      }
    });
  }

  it("email-send says the tool refuses `to`, so the card's and the address book's `to` is not passed through", () => {
    expect(skill("email-send")).toContain("The recipient goes in **`target`**: the tool refuses `to`.");
  });
});
