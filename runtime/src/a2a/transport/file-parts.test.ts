/**
 * The two halves of a file set crossing the wire: what a transport that cannot
 * carry one does, and what the parts look like when one does.
 *
 * And the part this build no longer sends: the per-file reference of the first
 * implementation, a url part with a length, a digest and a content version in
 * its Player One metadata. An older peer may still send one. It is read as the plain
 * A2A file part it also is, and its Player One half is ignored rather than refused.
 */

import type { Artifact, Part } from "@a2a-js/sdk";
import { describe, expect, it, vi } from "vitest";
import { A2A_PLAYER_ONE_METADATA_KEY } from "../wire/metadata-key.js";
import { A2A_TRANSFER_OFFER_FILENAME, A2A_TRANSFER_OFFER_MEDIA_TYPE } from "../wire/transfer-offer.js";
import { a2aOutboundFilePartJson } from "./client.js";
import { loadA2aSdk } from "./sdk-load.js";
import { a2aSdkArtifact, a2aSdkFileParts, a2aSdkTaskArtifacts } from "./sdk-mapping.js";
import { assertA2aTransportCarriesFiles, type A2aOutboundFilePart, type A2aTransport } from "./types.js";

const SHA = "b".repeat(64);

const OFFER = {
  v: 1,
  setId: "c".repeat(64),
  manifestUrl: `https://here.example/__files__/xfer_${"c".repeat(64)}/manifest`,
  manifestSha256: "d".repeat(64),
  fileCount: 2,
  totalBytes: 4096,
};

const SET: A2aOutboundFilePart = { offer: OFFER };

/**
 * The per-file part an older peer sends, exactly as that build wrote it: the
 * url content case, and `{ file: { cv, length, sha256 } }` under Player One's key.
 */
const OLDER_PEER_PART: Part = {
  content: { $case: "url", value: "https://older.example/__files__/a2a_abc/q3.csv" },
  filename: "q3.csv",
  mediaType: "text/csv",
  metadata: { [A2A_PLAYER_ONE_METADATA_KEY]: { file: { cv: 1, length: 4096, sha256: SHA } } },
};

function transport(carriesFiles?: true): Pick<A2aTransport, "carriesFiles"> {
  return carriesFiles ? { carriesFiles } : {};
}

describe("a transport that cannot carry a file set", () => {
  it("refuses the send rather than dropping the attachment", () => {
    const refusal = assertA2aTransportCarriesFiles(transport(), { files: [SET] });
    expect(refusal).toMatchObject({ status: "refused", reason: "files_unsupported" });
    expect(refusal?.detail).toContain("was not sent");
  });

  it("says nothing about a message with no files, and nothing about one it can carry", () => {
    expect(assertA2aTransportCarriesFiles(transport(), {})).toBeNull();
    expect(assertA2aTransportCarriesFiles(transport(), { files: [] })).toBeNull();
    expect(assertA2aTransportCarriesFiles(transport(true), { files: [SET] })).toBeNull();
  });

  it("fails closed: a transport written before files existed declares nothing and carries nothing", () => {
    // The inversion that makes the rule load-bearing. A transport that simply
    // does not mention the capability is the common case -- every double in
    // this tree -- and reading its silence as "yes" is how an attachment gets
    // dropped by code that was only ever written earlier than the feature.
    const send = vi.fn();
    const stream = vi.fn();
    const older = { send, stream } as unknown as A2aTransport;
    expect(assertA2aTransportCarriesFiles(older, { files: [SET] })).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });
});

describe("an offered set on the wire", () => {
  it("is the url content case naming the manifest, and the SDK's own parser reads it as one", async () => {
    const sdk = await loadA2aSdk();
    const message = sdk.Message.fromJSON({
      messageId: "m-1",
      contextId: "c-1",
      role: "ROLE_USER",
      parts: [{ text: "here they are" }, a2aOutboundFilePartJson(SET)],
    });
    const part = message.parts[1];
    expect(part?.content).toEqual({ $case: "url", value: OFFER.manifestUrl });
    expect(part?.filename).toBe(A2A_TRANSFER_OFFER_FILENAME);
    expect(part?.mediaType).toBe(A2A_TRANSFER_OFFER_MEDIA_TYPE);
  });

  it("carries no file facts of its own, and nothing a client would read as inline content", async () => {
    // THE TRAP THE PER-FILE PART WAS BUILT AROUND, pinned for the set: A2A's
    // inline case is spelled `bytes` and holds base64, so nothing may appear
    // there. And the per-file bag is gone: a set says what it holds in its
    // manifest, which only the paired peer can fetch.
    const sdk = await loadA2aSdk();
    const json = JSON.stringify(
      sdk.Message.toJSON(
        sdk.Message.fromJSON({
          messageId: "m-2",
          contextId: "c-1",
          role: "ROLE_USER",
          parts: [a2aOutboundFilePartJson(SET)],
        }),
      ),
    );
    expect(json).not.toContain('"bytes"');
    expect(json).not.toContain('"file"');
    expect(json).toContain(OFFER.manifestSha256);
  });

  it("round-trips through the SDK into the same offer the far side accepts", async () => {
    const sdk = await loadA2aSdk();
    const message = sdk.Message.fromJSON({
      messageId: "m-3",
      contextId: "c-1",
      role: "ROLE_USER",
      parts: [a2aOutboundFilePartJson(SET)],
    });
    expect(a2aSdkFileParts(message.parts)).toEqual([
      {
        name: A2A_TRANSFER_OFFER_FILENAME,
        mediaType: A2A_TRANSFER_OFFER_MEDIA_TYPE,
        uri: OFFER.manifestUrl,
        offer: OFFER,
      },
    ]);
  });
});

describe("an older peer's per-file part", () => {
  it("is read as a plain file part: its Player One half is ignored, and it offers nothing", () => {
    expect(a2aSdkFileParts([OLDER_PEER_PART])).toEqual([
      { name: "q3.csv", mediaType: "text/csv", uri: "https://older.example/__files__/a2a_abc/q3.csv" },
    ]);
  });

  it("is ignored the same way whatever content version it names, rather than refused for a new one", () => {
    const newer: Part = {
      ...OLDER_PEER_PART,
      metadata: { [A2A_PLAYER_ONE_METADATA_KEY]: { file: { cv: 99, length: 4096, sha256: SHA } } },
    };
    const malformed: Part = { ...OLDER_PEER_PART, metadata: { [A2A_PLAYER_ONE_METADATA_KEY]: { file: "not a bag" } } };
    expect(a2aSdkFileParts([newer])).toEqual(a2aSdkFileParts([OLDER_PEER_PART]));
    expect(a2aSdkFileParts([malformed])).toEqual(a2aSdkFileParts([OLDER_PEER_PART]));
  });
});

describe("reading an artifact back", () => {
  // Whole SDK shapes, not partial ones behind a cast: the point of the case
  // below is that the streamed reading and the polled reading agree, and a cast
  // that hid a missing field would let them agree about something else.
  const setPart: Part = {
    content: { $case: "url", value: OFFER.manifestUrl },
    filename: A2A_TRANSFER_OFFER_FILENAME,
    mediaType: A2A_TRANSFER_OFFER_MEDIA_TYPE,
    metadata: { [A2A_PLAYER_ONE_METADATA_KEY]: { transfer: OFFER } },
  };

  it("gives an artifact the same reading whether it was streamed or polled", () => {
    const artifact: Artifact = {
      artifactId: "art-1",
      name: "files",
      description: "",
      parts: [setPart],
      metadata: undefined,
      extensions: [],
    };
    const streamed = a2aSdkArtifact(artifact);
    const polled = a2aSdkTaskArtifacts({ artifacts: [artifact] });
    // ONE READER, PROVED BY EQUALITY rather than by two assertions that could
    // drift: a receiver recovering a lost transfer through a task read has to
    // find the same offer the stream gave it.
    expect(polled).toEqual([streamed]);
    expect(streamed).toEqual({
      artifactId: "art-1",
      name: "files",
      uri: OFFER.manifestUrl,
      mediaType: A2A_TRANSFER_OFFER_MEDIA_TYPE,
      offer: OFFER,
    });
  });

  it("reports an older peer's per-file artifact with nothing to take", () => {
    const artifact: Artifact = {
      artifactId: "art-old",
      name: "Q3",
      description: "",
      parts: [OLDER_PEER_PART],
      metadata: undefined,
      extensions: [],
    };
    expect(a2aSdkArtifact(artifact)).toEqual({
      artifactId: "art-old",
      name: "Q3",
      uri: "https://older.example/__files__/a2a_abc/q3.csv",
      mediaType: "text/csv",
    });
  });

  it("reports an artifact a general client offered without any of Player One's facts", () => {
    expect(a2aSdkArtifact({ artifactId: "art-2", name: "", parts: [] })).toEqual({ artifactId: "art-2" });
  });
});
