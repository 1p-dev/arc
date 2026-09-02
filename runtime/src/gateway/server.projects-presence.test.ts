import { describe, expect, test } from "vitest";
import {
  clearProjectEntityPresenceChecks,
  projectEntityTypesWithPresenceCheck,
} from "../projects/entity-presence.js";
import { installGatewayTestHooks, withGatewayServer } from "./test-helpers.server.js";

installGatewayTestHooks();

describe("gateway boot registers the presence checks it owns", () => {
  // Without these, the project store cannot tell a real id from one that names
  // nothing, and membership writes accept both (#401). Every other test of that
  // behaviour registers the check itself, so only this one fails if boot stops
  // calling them.
  test("agent and scheduled_task are claimed once the server has started", async () => {
    clearProjectEntityPresenceChecks();
    expect(projectEntityTypesWithPresenceCheck()).toEqual([]);

    await withGatewayServer(async () => {
      expect(projectEntityTypesWithPresenceCheck()).toEqual(
        expect.arrayContaining(["agent", "scheduled_task"]),
      );
    });
  });
});
