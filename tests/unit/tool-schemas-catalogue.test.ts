import { describe, expect, it } from "vitest";

// The module itself, not the seam that re-exports it beside five others: the
// pin is this module's export surface as data.
import * as schemas from "../../easyclaw/src/agents/tools/registry/tool-schemas.js";
import { FLOWDOWN_ACCESS_PATTERN, FLOWDOWN_CONNECTION_ID_PATTERN, FlowdownCredentialIdentitySchema } from "../../easyclaw/src/flowdown/credential-identity.js";

/**
 * Chunk 05 characterisation: every exported tool input schema is a contract
 * with the model (the bytes the gateway normalises and advertises), so the
 * whole module is pinned as data before it moves to the gateway. A schema
 * that changes shows up here as a snapshot diff, never as a silent drift.
 */

function exportedValues(): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schemas)
      .filter(([, value]) => typeof value !== "function")
      .map(([name, value]) => [name, value instanceof Set ? [...value].sort() : value]),
  );
}

describe("tool schemas as data", () => {
  it("exports exactly the pinned names", () => {
    expect(Object.keys(schemas).sort()).toMatchSnapshot();
  });

  it("exports byte-identical schema objects", () => {
    expect(JSON.stringify(exportedValues(), null, 2)).toMatchSnapshot();
  });

  it("declares every input schema as an object schema", () => {
    for (const [name, value] of Object.entries(exportedValues())) {
      if (!name.endsWith("Input")) continue;
      expect((value as { type?: string }).type, name).toBe("object");
      expect(typeof (value as { properties?: unknown }).properties, name).toBe("object");
    }
  });
});

describe("orchestration agent vocabulary", () => {
  it("names the coordinator and the two orchestration agents", () => {
    expect(schemas.COORDINATOR_AGENT_ID).toBe("coordinator");
    expect([...schemas.ORCHESTRATION_AGENTS].sort()).toEqual(["coordinator", "main"]);
    expect(schemas.isCoordinatorAgent("coordinator")).toBe(true);
    expect(schemas.isCoordinatorAgent("main")).toBe(false);
    expect(schemas.isCoordinatorAgent("Coordinator")).toBe(false);
    expect(schemas.isOrchestrationAgent("main")).toBe(true);
    expect(schemas.isOrchestrationAgent("coordinator")).toBe(true);
    expect(schemas.isOrchestrationAgent("worker")).toBe(false);
    expect(schemas.isOrchestrationAgent("")).toBe(false);
  });
});

describe("job_create seals the credential identity schema (#604)", () => {
  it("validates each workflow credential against the one shared identity schema", () => {
    const workflow = (schemas.JobCreateInput.properties as Record<string, any>).workflow;
    expect(workflow.properties.credentials.type).toBe("array");
    expect(workflow.properties.credentials.items).toBe(FlowdownCredentialIdentitySchema);
  });

  it("keeps the identifier patterns flow_build accepts", () => {
    expect(FLOWDOWN_CONNECTION_ID_PATTERN).toBe("^[a-z0-9][a-z0-9-]{0,63}$");
    expect(FLOWDOWN_ACCESS_PATTERN).toBe("^[a-z0-9][a-z0-9_-]{0,63}$");
    expect(FlowdownCredentialIdentitySchema.required).toEqual(["name"]);
    expect(FlowdownCredentialIdentitySchema.properties.capability.pattern).toBe(
      FLOWDOWN_CONNECTION_ID_PATTERN,
    );
    expect(FlowdownCredentialIdentitySchema.properties.connectionRef.required).toEqual([
      "source",
      "provider",
      "adapter",
      "id",
    ]);
  });
});
