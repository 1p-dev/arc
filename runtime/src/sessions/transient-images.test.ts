import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { markImagesTransient, withoutTransientImages } from "./transient-images.js";

const still = { type: "image" as const, data: "QUJDRA==", mimeType: "image/jpeg" };
const sent = { type: "image" as const, data: "RUZHSA==", mimeType: "image/png" };

describe("transient images", () => {
  it("marks copies, and leaves the images it was given alone", () => {
    const images = [still];
    const marked = markImagesTransient(images);
    expect(marked).toEqual([{ ...still, transient: true }]);
    expect(images[0]).not.toHaveProperty("transient");
  });

  it("leaves the transient images out of the persisted copy only", () => {
    const [camera] = markImagesTransient([still]);
    const live = { role: "user", content: [{ type: "text", text: "what is this?" }, camera, sent] } as AgentMessage;
    const persisted = withoutTransientImages(live);
    expect(persisted).toEqual({ role: "user", content: [{ type: "text", text: "what is this?" }, sent] });
    expect((live as { content: unknown[] }).content).toHaveLength(3);
  });

  it("returns any other message as it is", () => {
    const plain = { role: "user", content: [{ type: "text", text: "hi" }, sent] } as AgentMessage;
    const text = { role: "user", content: "hi" } as AgentMessage;
    const assistant = { role: "assistant", content: markImagesTransient([still]) } as unknown as AgentMessage;
    expect(withoutTransientImages(plain)).toBe(plain);
    expect(withoutTransientImages(text)).toBe(text);
    expect(withoutTransientImages(assistant)).toBe(assistant);
  });

  it("is applied by the session-manager guard, so neither the transcript nor the next turn's history holds the still", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-transient-images-"));
    try {
      const transcript = path.join(dir, "session.jsonl");
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "s1", timestamp: new Date(0).toISOString(), cwd: dir })}\n`,
      );
      const guarded = guardSessionManager(SessionManager.open(transcript), {});
      const live = {
        role: "user",
        content: [{ type: "text", text: "what is this?" }, ...markImagesTransient([still])],
        timestamp: 1,
      };
      guarded.appendMessage(live as never);
      guarded.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "a kettle" }],
        timestamp: 2,
        stopReason: "stop",
        usage: { input: 0, output: 0, totalTokens: 0 },
      } as never);
      // The live message keeps it for the rest of this turn.
      expect(live.content).toHaveLength(2);
      const written = fs.readFileSync(transcript, "utf8");
      expect(written).toContain("what is this?");
      expect(written).not.toContain(still.data);
      const history = SessionManager.open(transcript).buildSessionContext().messages;
      expect(JSON.stringify(history)).not.toContain(still.data);
      expect(history[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "what is this?" }] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
