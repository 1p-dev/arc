import { describe, expect, test } from "vitest";
import {
  clearProjectEntityPresenceChecks,
  projectEntityTypesWithPresenceCheck,
} from "../projects/entity-presence.js";
import { installGatewayTestHooks, withGatewayServer } from "./test-helpers.server.js";

installGatewayTestHooks();

describe("gateway boot registers the agent presence check", () => {
  // Without this, the project store cannot tell a real agent id from one that
  // names nothing, and membership writes accept both (#401). Every other test
  // of that behaviour registers the check itself, so only this one fails if
  // boot stops calling it.
  test("agent is a claimed entity type once the server has started", async () => {
    clearProjectEntityPresenceChecks();
    expect(projectEntityTypesWithPresenceCheck()).not.toContain("agent");

    await withGatewayServer(async () => {
      expect(projectEntityTypesWithPresenceCheck()).toContain("agent");
    });
  });
});
