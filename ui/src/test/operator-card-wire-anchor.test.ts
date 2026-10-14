import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The UI half of the operator card's timezone and notes speaks a contract the
 * runtime owns (`lane/user-md-retire-runtime`, commit "the operator card holds
 * notes for agents and a strict time zone"). The UI tests mock the gateway, so
 * a rename on the runtime side would leave them green and the page silent.
 * These anchors read the runtime's own source for every name the UI relies on,
 * so a change there fails here and says where to look.
 */

function runtimeSource(path: string): string {
  const full = resolve(process.cwd(), "..", path);
  expect(existsSync(full), `${path} has moved: re-point this anchor at its new home`).toBe(true);
  return readFileSync(full, "utf8");
}

describe("the operator card's wire, anchored to the runtime", () => {
  it("registers the timezone hint RPC the UI sends on connect, and answers the notes limit", () => {
    const gateway = runtimeSource("runtime/src/gateway/player-one-registrations/runtime/contactsGateway.ts");
    expect(gateway).toContain('register("contacts.operator.timezoneHint.set"');
    expect(gateway).toContain('register("contacts.operator.get"');
    expect(gateway).toContain("agentNotesMaxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES");
    expect(gateway).toContain("timezoneHint");
    // The fields `contacts.update` takes from the card editor.
    expect(gateway).toContain("params?.agentNotes");
    expect(gateway).toContain("params?.agentNotesRevision");
    expect(gateway).toContain("params?.timezone");
  });

  it("registers the language hint RPC the UI sends on connect", () => {
    const gateway = runtimeSource("runtime/src/gateway/player-one-registrations/runtime/contactsGateway.ts");
    expect(gateway).toContain('register("contacts.operator.languageHint.set"');
    expect(gateway).toContain("params?.language");
  });

  it("refuses with the codes the card editor shows beside its fields", () => {
    expect(runtimeSource("runtime/src/infra/iana-time-zone.ts")).toContain('INVALID_TIMEZONE_CODE = "invalid_timezone"');
    const contacts = runtimeSource("runtime/src/flowdown/runtime/contacts.ts");
    expect(contacts).toContain('"notes_too_long"');
    expect(contacts).toContain('"revision_conflict"');
  });
});
