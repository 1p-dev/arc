// A harness reply whose model is not known keeps the placeholder `ACP_TURN_ASSISTANT_SHAPE` writes, and the chat's
// reply footer names no model for it rather than "acp runtime" (`ui/src/lib/reply-model.ts`, which cannot import it).
// This fails when the copy drifts. Read as text, so the runtime's type-check never follows it out of the package.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildGatewayInjectedAssistantMessage } from "../gateway/server-methods/chat-transcript-inject.js";
import { ACP_TURN_ASSISTANT_SHAPE } from "./acp-turn-transcript.js";

const copy = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "ui", "src", "lib", "reply-model.ts"),
  "utf8",
);

describe("the reply footer knows the runtime's placeholder models", () => {
  it("for a harness reply whose model is not known", () => {
    expect(copy).toContain(`"${ACP_TURN_ASSISTANT_SHAPE.provider}/${ACP_TURN_ASSISTANT_SHAPE.model}"`);
  });

  it("for a line the gateway injected", () => {
    const injected = buildGatewayInjectedAssistantMessage({ message: "x" });
    expect(copy).toContain(`"${String(injected.provider)}/${String(injected.model)}"`);
  });
});
