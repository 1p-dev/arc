/**
 * A voice note's <chat-attachments> manifest must list the draft's files (#536).
 *
 * The manifest is what tells the agent a file exists. `prepareVoiceMediaPending`
 * rebuilds it, and it used to rebuild from voice-recorder entries only -- so a
 * voice note sent with an invoice in the draft uploaded the invoice, put it in
 * the workspace, and then shipped a manifest naming only the recording. The
 * agent replied "I only received your voice note, not an invoice file" while
 * the PDF sat on disk. Three times, across the operator's retries.
 *
 * Nothing errored, and this is why it survived a night of testing: the
 * attachments ARRAY still carried the file, so a test asserting on that array
 * passed. The manifest is a different artefact, built by a different rule, and
 * it is the one the agent reads.
 *
 * These assert the rule directly. Against the old filter the first case fails.
 */
import { describe, expect, it } from "vitest";
import {
  appendAttachmentManifest,
  buildAttachmentManifestRefs,
  extractAttachmentManifest,
} from "@/lib/chat-attachment-store";

const RECORDING = {
  workspaceId: "ws-1",
  path: "attachments/2026/aug/22/recording-09-31-11.webm",
  fileName: "recording-09-31-11.webm",
  mimeType: "audio/webm",
  size: 4096,
  origin: "voice-recorder" as const,
};

const INVOICE = {
  workspaceId: "ws-1",
  path: "attachments/2026/aug/22/Invoice INV-0001.pdf",
  fileName: "Invoice INV-0001.pdf",
  mimeType: "application/pdf",
  size: 83483,
};

describe("the voice-note attachment manifest", () => {
  it("lists a draft file alongside the recording", () => {
    // The failing turn, reconstructed: one recording, one uploaded invoice.
    const refs = buildAttachmentManifestRefs([INVOICE, RECORDING]);
    const names = refs.map((r) => r.fileName);

    expect(names).toContain("Invoice INV-0001.pdf");
    expect(names).toContain("recording-09-31-11.webm");
    expect(refs).toHaveLength(2);
  });

  it("keeps origin on the recording and omits it elsewhere", () => {
    const [invoice, recording] = buildAttachmentManifestRefs([INVOICE, RECORDING]);

    // Consumers test `=== "voice-recorder"` and treat anything else as absent,
    // so a non-voice attachment must carry no origin rather than a new value.
    expect("origin" in invoice).toBe(false);
    expect(recording.origin).toBe("voice-recorder");
  });

  it("drops an attachment that never uploaded", () => {
    // No workspaceId/path means no reference the agent could open. Listing it
    // would name a file that is not there, which is worse than omitting it.
    const refs = buildAttachmentManifestRefs([
      { fileName: "never-uploaded.pdf", mimeType: "application/pdf" },
      RECORDING,
    ]);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.fileName).toBe("recording-09-31-11.webm");
  });

  it("round-trips through the manifest the agent actually reads", () => {
    // End to end over the artefact: build the refs, append the manifest, and
    // read it back the way the gateway does.
    const text = appendAttachmentManifest("", buildAttachmentManifestRefs([INVOICE, RECORDING]));
    const parsed = extractAttachmentManifest(text);

    expect(parsed.attachments.map((a) => a.fileName)).toEqual([
      "Invoice INV-0001.pdf",
      "recording-09-31-11.webm",
    ]);
  });

  it("names a file-less voice entry sensibly, and a file-less other entry differently", () => {
    const [other, voice] = buildAttachmentManifestRefs([
      { workspaceId: "ws-1", path: "p/other", mimeType: "application/pdf" },
      { workspaceId: "ws-1", path: "p/voice", mimeType: "audio/webm", origin: "voice-recorder" },
    ]);
    expect(voice.fileName).toBe("recording.webm");
    expect(other.fileName).toBe("attachment");
  });
});
