import { describe, expect, it } from "vitest";
import type { TurnOrigin } from "./message-origin.js";
import { isPersonsInsideMessage, isPersonsTypedEntry, turnUseContext } from "./turn-use-context.js";

const own: TurnOrigin = { origin: "operator", passedOn: false };

describe("turnUseContext", () => {
  it("a person's own chat message is attended and inside", () => {
    expect(turnUseContext(own, { inputProvenance: { kind: "external_user" }, trigger: "user" })).toEqual({
      unattended: false,
      outside: false,
    });
  });

  it("a turn with its own scheduled-job mark is unattended", () => {
    expect(turnUseContext({ ...own, scheduledJobs: ["job-1"] }).unattended).toBe(true);
  });

  it("a turn that only received a job's mark one hop away is unattended", () => {
    const turn: TurnOrigin = { ...own, passedOn: true, scheduledJobs: ["job-1"], receivedScheduledJobs: ["job-1"] };
    expect(turnUseContext(turn, { inputProvenance: { kind: "inter_session" } }).unattended).toBe(true);
  });

  it("a message carrying a job's mark in its provenance is unattended", () => {
    expect(turnUseContext(own, { inputProvenance: { kind: "inter_session", scheduledJobs: ["j"] } }).unattended).toBe(
      true,
    );
  });

  it("a cron run is unattended, and a cron origin of unknown maker is not outside", () => {
    expect(turnUseContext({ origin: "cron", passedOn: false })).toEqual({ unattended: true, outside: false });
    expect(turnUseContext(own, { trigger: "cron" }).unattended).toBe(true);
    expect(turnUseContext(own, { trigger: "heartbeat" }).unattended).toBe(true);
  });

  it("the runtime's own entry with no person is unattended (notice, flow step)", () => {
    expect(turnUseContext(own, { systemEntries: [{ type: "notice" }] }).unattended).toBe(true);
    expect(turnUseContext(own, { inputProvenance: { kind: "internal_system" } }).unattended).toBe(true);
  });

  it("a restart's resume of a person's own turn stays attended", () => {
    expect(turnUseContext(own, { systemEntries: [{ type: "resume" }], resumesOwnChatTurn: true }).unattended).toBe(
      false,
    );
  });

  it("another inside agent's message is neither unattended nor outside", () => {
    expect(
      turnUseContext({ origin: "operator", passedOn: true }, { inputProvenance: { kind: "inter_session" } }),
    ).toEqual({ unattended: false, outside: false });
  });

  it.each(["direct", "group", "phone", "contact", "remote", "hook", "api"] as const)(
    "a %s origin is outside",
    (origin) => {
      expect(turnUseContext({ origin, passedOn: false }).outside).toBe(true);
    },
  );

  it("the operator's message in a chat that may not pass an inside origin on (group, contact's, sandboxed) is outside", () => {
    expect(turnUseContext({ ...own, sessionRefused: true }).outside).toBe(true);
  });

  it("an unstamped, unreadable or unverified turn is outside (fail closed)", () => {
    expect(turnUseContext({ passedOn: true }).outside).toBe(true);
    expect(turnUseContext({ ...own, unreadable: true }).outside).toBe(true);
    expect(turnUseContext({ ...own, unverifiedReason: "no-turn-start" }).outside).toBe(true);
  });
});

describe("isPersonsTypedEntry", () => {
  it("is false for another session's, the runtime's own and another instance's input", () => {
    expect(isPersonsTypedEntry({ inputProvenance: { kind: "inter_session" } })).toBe(false);
    expect(isPersonsTypedEntry({ inputProvenance: { kind: "internal_system" } })).toBe(false);
    expect(isPersonsTypedEntry({ inputProvenance: { kind: "remote_peer" } })).toBe(false);
    expect(isPersonsTypedEntry({ systemEntries: [{}] })).toBe(false);
    expect(isPersonsTypedEntry({ inputProvenance: { kind: "external_user" } })).toBe(true);
  });
});

describe("isPersonsInsideMessage", () => {
  it("is true only for a message a person typed whose own turn is inside", () => {
    const typed = { inputProvenance: { kind: "external_user" as const } };
    expect(isPersonsInsideMessage(own, typed)).toBe(true);
    expect(isPersonsInsideMessage({ ...own, origin: "contact" }, typed)).toBe(false);
    expect(isPersonsInsideMessage(own, { inputProvenance: { kind: "inter_session" } })).toBe(false);
    expect(isPersonsInsideMessage(own, { ...typed, systemEntries: [{}] })).toBe(false);
  });
});
