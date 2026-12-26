import { describe, expect, it } from "vitest";
import { isOperatorsOwnMessage } from "./operators-own-message.js";

describe("the operator's own message", () => {
  it.each([
    ["sent on their connection", { senderIsOwner: true, ownerAuthoritySource: "connection" as const }],
    ["written in a chat another instance opened", { senderIsOwner: true, ownerAuthoritySource: "owner-turn" as const }],
    ["run as a command on this machine", { senderIsOwner: true }],
    [
      "typed in the web chat",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection" as const,
        inputProvenance: { kind: "external_user" as const },
      },
    ],
    [
      "queued on their own connection",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp" as const,
        inputProvenance: { kind: "external_user" as const, origin: "operator" as const },
      },
    ],
  ])("is one %s", (_label, message) => {
    expect(isOperatorsOwnMessage(message)).toBe(true);
  });

  it.each([
    ["from someone else", { senderIsOwner: false, ownerAuthoritySource: "none" as const }],
    ["in the operator's session only", { senderIsOwner: true, ownerAuthoritySource: "session-stamp" as const }],
    [
      "queued by someone else in the operator's session",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp" as const,
        inputProvenance: { kind: "external_user" as const, origin: "direct" as const },
      },
    ],
    [
      "another session sends on the operator's behalf",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp" as const,
        inputProvenance: { kind: "inter_session" as const, origin: "operator" as const },
      },
    ],
    ["a connected harness sends for them", { senderIsOwner: true, ownerAuthoritySource: "delegated" as const }],
    [
      "another session sends on an owner's connection",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection" as const,
        inputProvenance: { kind: "inter_session" as const },
      },
    ],
    [
      "the runtime writes",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection" as const,
        inputProvenance: { kind: "internal_system" as const },
      },
    ],
  ])("is not one %s", (_label, message) => {
    expect(isOperatorsOwnMessage(message)).toBe(false);
  });
});
