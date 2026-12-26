import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The `list` note is the INTERPRETATION an agent reads. The tool already
 * passed the provider row's `enabled` bit through untouched, but the note
 * documented only account `disabled`, `issues` and `unavailableModels` -- so
 * an assistant asked about a provider enumerated those three and reported a
 * switched-off provider as live.
 *
 * That was harmless only while the bit was unflippable from the UI. The
 * provider switch removes that protection, and it ships in the same increment
 * as the admission gate that makes "off" true end to end -- so the note now
 * describes the enforced world, and the trap it must avoid is the opposite
 * one: switched-off models stay LISTED (ruling 23), so an agent reasoning
 * from catalogue presence would call an unusable provider available.
 *
 * Asserted against the source text rather than a rendered call because the
 * note is a constant: what ships is exactly what is written here.
 */
// A DISK read of the module's own source, not an import: the note is a
// constant and what ships is exactly what is written there. `import.meta.dirname`
// rather than `__dirname` -- this is an ES module in the runtime lane, where
// `__dirname` does not exist. The read is why this suite had to travel with the
// file: an import census would never have found it.
const NOTE = readFileSync(path.resolve(import.meta.dirname, "providers.ts"), "utf8");

function listNote(): string {
  const marker = "`providers` = connected provider rows";
  const start = NOTE.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  return NOTE.slice(start, NOTE.indexOf('",', start));
}

describe("providers tool: the list note teaches the provider enabled bit", () => {
  it("names the bit and what switching it off actually does", () => {
    const note = listNote();
    expect(note).toContain("`enabled`");
    expect(note).toContain("enabled: false");
    // The agent has to know this is provider-WIDE, not one account.
    expect(note.toLowerCase()).toContain("whole provider");
  });

  it("refuses the claim the operator's assistant actually made", () => {
    const note = listNote();
    // It enumerated the three documented classes and called a switched-off
    // provider live. This is the sentence that stops that.
    expect(note).toContain("never report");
    expect(note).toContain("live or available");
  });

  it("warns that being listed is not evidence of being usable", () => {
    const note = listNote();
    // Ruling 23 keeps switched-off models VISIBLE, so an agent reasoning
    // "it is in the catalogue, therefore it works" would be wrong for a
    // reason the catalogue itself cannot tell it.
    expect(note).toContain("stay LISTED");
    expect(note).toContain("not evidence it is usable");
  });

  it("tells the agent where the operator changes it", () => {
    expect(listNote()).toContain("Admin → Accounts & Pools");
  });

  it("frames it as operator intent, like an account disable", () => {
    const note = listNote();
    expect(note).toContain("deliberate operator intent");
    expect(note).toContain("not a fault");
    // The tool can see this state; it must not imply it can change it.
    expect(note).toContain("not yours to change");
  });

  it("still documents the three classes it always covered", () => {
    const note = listNote();
    // The addition must not have displaced the existing vocabulary.
    expect(note).toContain("`disabled`");
    expect(note).toContain("`issues`");
    expect(note).toContain("`unavailableModels`");
  });
});
