/**
 * The two halves of a file reference crossing the wire: what a transport that
 * cannot carry one does, and what the parts look like when one does.
 */

import type { Artifact, Part } from "@a2a-js/sdk";
import { describe, expect, it, vi } from "vitest";
import { A2A_CONTENT_VERSION } from "../files/content-contract.js";
import { A2A_EASY_METADATA_KEY } from "../wire/envelope.js";
import { a2aOutboundFilePartJson } from "./client.js";
import { loadA2aSdk } from "./sdk-load.js";
import { a2aSdkArtifact, a2aSdkFileParts, a2aSdkTaskArtifacts } from "./sdk-mapping.js";
import { assertA2aTransportCarriesFiles, type A2aOutboundFilePart, type A2aTransport } from "./types.js";

const SHA = "b".repeat(64);

const FILE: A2aOutboundFilePart = {
  uri: "https://here.example/__files__/a2a_abc/q3.csv",
  name: "q3.csv",
  mediaType: "text/csv",
  length: 4096,
  sha256: SHA,
  contentVersion: A2A_CONTENT_VERSION,
};

function transport(carriesFiles?: true): Pick<A2aTransport, "carriesFiles"> {
  return carriesFiles ? { carriesFiles } : {};
}

describe("a transport that cannot carry a file part", () => {
  it("refuses the send rather than dropping the attachment", () => {
    const refusal = assertA2aTransportCarriesFiles(transport(), { files: [FILE] });
    expect(refusal).toMatchObject({ status: "refused", reason: "files_unsupported" });
    expect(refusal?.detail).toContain("was not sent");
  });

  it("says nothing about a message with no files, and nothing about one it can carry", () => {
    expect(assertA2aTransportCarriesFiles(transport(), {})).toBeNull();
    expect(assertA2aTransportCarriesFiles(transport(), { files: [] })).toBeNull();
    expect(assertA2aTransportCarriesFiles(transport(true), { files: [FILE] })).toBeNull();
  });

  it("fails closed: a transport written before files existed declares nothing and carries nothing", () => {
    // The inversion that makes the rule load-bearing. A transport that simply
    // does not mention the capability is the common case -- every double in
    // this tree -- and reading its silence as "yes" is how an attachment gets
    // dropped by code that was only ever written earlier than the feature.
    const send = vi.fn();
    const stream = vi.fn();
    const older = { send, stream } as unknown as A2aTransport;
    expect(assertA2aTransportCarriesFiles(older, { files: [FILE] })).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });
});

describe("an offered file on the wire", () => {
  it("is the url content case, and the SDK's own parser reads it as one", async () => {
    const sdk = await loadA2aSdk();
    const message = sdk.Message.fromJSON({
      messageId: "m-1",
      contextId: "c-1",
      role: "ROLE_USER",
      parts: [{ text: "here it is" }, a2aOutboundFilePartJson(FILE)],
    });
    const part = message.parts[1];
    expect(part?.content).toEqual({ $case: "url", value: FILE.uri });
    expect(part?.filename).toBe("q3.csv");
    expect(part?.mediaType).toBe("text/csv");
  });

  it("puts the length nowhere a client would read as content", async () => {
    // THE TRAP, PINNED. `4096` must not appear as `bytes`, which is A2A's
    // inline base64 case: a part carrying a number there is one a general
    // client tries to decode a file out of. Asserted over the whole
    // round-tripped JSON, because the name is what is forbidden.
    const sdk = await loadA2aSdk();
    const json = sdk.Message.toJSON(
      sdk.Message.fromJSON({
        messageId: "m-2",
        contextId: "c-1",
        role: "ROLE_USER",
        parts: [a2aOutboundFilePartJson(FILE)],
      }),
    );
    expect(JSON.stringify(json)).not.toContain('"bytes"');
    expect(JSON.stringify(json)).toContain(SHA);
  });

  it("round-trips through the SDK into the same reference a receiver downloads from", async () => {
    const sdk = await loadA2aSdk();
    const message = sdk.Message.fromJSON({
      messageId: "m-3",
      contextId: "c-1",
      role: "ROLE_USER",
      parts: [a2aOutboundFilePartJson(FILE)],
    });
    expect(a2aSdkFileParts(message.parts)[0]).toEqual({
      name: FILE.name,
      mediaType: FILE.mediaType,
      uri: FILE.uri,
      length: FILE.length,
      sha256: FILE.sha256,
      contentVersion: FILE.contentVersion,
    });
  });
});

describe("reading an Easy peer's file part back", () => {
  // Whole SDK shapes, not partial ones behind a cast: the point of the case
  // below is that the streamed reading and the polled reading agree, and a cast
  // that hid a missing field would let them agree about something else.
  const part: Part = {
    content: { $case: "url", value: FILE.uri },
    filename: "q3.csv",
    mediaType: "text/csv",
    metadata: { [A2A_EASY_METADATA_KEY]: { file: { cv: A2A_CONTENT_VERSION, length: 4096, sha256: SHA } } },
  };

  it("carries the length, the digest and the version off the part's metadata", () => {
    expect(a2aSdkFileParts([part])[0]).toEqual({
      name: "q3.csv",
      mediaType: "text/csv",
      uri: FILE.uri,
      length: 4096,
      sha256: SHA,
      contentVersion: A2A_CONTENT_VERSION,
    });
  });

  it("carries a version it cannot read, and nothing else, so the refusal can name it", () => {
    const newer = {
      ...part,
      metadata: { [A2A_EASY_METADATA_KEY]: { file: { cv: A2A_CONTENT_VERSION + 1, length: 4096, sha256: SHA } } },
    };
    expect(a2aSdkFileParts([newer])[0]).toEqual({
      name: "q3.csv",
      mediaType: "text/csv",
      uri: FILE.uri,
      contentVersion: A2A_CONTENT_VERSION + 1,
    });
  });

  it("gives an artifact the same reading whether it was streamed or polled", () => {
    const artifact: Artifact = {
      artifactId: "art-1",
      name: "Q3",
      description: "",
      parts: [part],
      metadata: undefined,
      extensions: [],
    };
    const streamed = a2aSdkArtifact(artifact);
    const polled = a2aSdkTaskArtifacts({ artifacts: [artifact] });
    // ONE READER, PROVED BY EQUALITY rather than by two assertions that could
    // drift: a receiver recovering a lost transfer through a task read has to
    // find the same reference the stream gave it.
    expect(polled).toEqual([streamed]);
    expect(streamed).toEqual({
      artifactId: "art-1",
      name: "Q3",
      uri: FILE.uri,
      mediaType: "text/csv",
      length: 4096,
      sha256: SHA,
      contentVersion: A2A_CONTENT_VERSION,
    });
  });

  it("reports an artifact a general client offered without any of Easy's facts", () => {
    expect(a2aSdkArtifact({ artifactId: "art-2", name: "", parts: [] })).toEqual({ artifactId: "art-2" });
  });
});
