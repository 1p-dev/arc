import * as extensionApi from "easy/extension-api";
import { describe, expect, it } from "vitest";

describe("extension-api compat surface", () => {
  it("keeps legacy agent helpers importable", () => {
    expect(typeof extensionApi.runEmbeddedPiAgent).toBe("function");
    expect(typeof extensionApi.resolveAgentDir).toBe("function");
    expect(typeof extensionApi.resolveAgentWorkspaceDir).toBe("function");
    expect(typeof extensionApi.resolveAgentTimeoutMs).toBe("function");
    expect(typeof extensionApi.ensureAgentWorkspace).toBe("function");
  });

  it("keeps legacy defaults and session helpers importable", () => {
    // There is no default model constant: the default is the router's answer.
    expect("DEFAULT_MODEL" in extensionApi).toBe(false);
    expect(typeof extensionApi.DEFAULT_PROVIDER).toBe("string");
    expect(typeof extensionApi.resolveStorePath).toBe("function");
    expect(typeof extensionApi.loadSessionStore).toBe("function");
    expect(typeof extensionApi.saveSessionStore).toBe("function");
    expect(typeof extensionApi.resolveSessionFilePath).toBe("function");
  });
});
