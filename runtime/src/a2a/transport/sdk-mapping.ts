/**
 * The A2A protocol's vocabulary read into Easy's, and nothing the other way.
 *
 * ONE PLACE, BECAUSE BOTH HALVES READ THE SAME WIRE. The client reads a peer's
 * task state off a response and the server route reads a peer's message off a
 * request; if each mapped for itself the two would eventually disagree about
 * what `TASK_STATE_AUTH_REQUIRED` means on one instance.
 *
 * KEYED ON THE PROTOBUF NAME, NOT THE NUMBER. `@a2a-js/sdk` generates
 * `TaskState` as a numeric enum, and a table of numeric literals here would be
 * a private copy of somebody else's enum ordering -- the kind that keeps
 * compiling while it goes wrong. The names (`TASK_STATE_WORKING`) are the wire
 * constants: they are what `taskStateToJSON` emits and what a JSON task
 * carries, so they are what this file compares. `sdk-mapping.test.ts` walks the
 * SDK's own enum through `taskStateToJSON` and fails when a member appears that
 * this table does not name.
 *
 * DEFAULT-DENY, AND THE DEFAULT IS ALREADY SAFE. An unrecognised state becomes
 * `unknown`, which `conversation/task-state.ts` deliberately makes non-terminal:
 * a state this build cannot classify is one nobody may declare finished.
 *
 * NO SDK IMPORT. Types only, which erase; the values live behind
 * `sdk-load.ts`. That is what keeps this module free for a caller that only
 * wants to read a state name out of a stored row.
 */

import type { Artifact, Message, Part, Task } from "@a2a-js/sdk";
import { type A2aPublicTaskState, normalizeA2aPublicTaskState } from "../conversation/task-state.js";
import { readA2aWireFileMetadata } from "../wire/file-metadata.js";
import { readA2aWireTransferOffer } from "../wire/transfer-offer.js";
import type { A2aTaskArtifact } from "./types.js";

/**
 * The protobuf enum name for every state this build understands.
 *
 * `TASK_STATE_UNSPECIFIED` and `UNRECOGNIZED` are absent on purpose: both mean
 * "the peer did not say", and the honest record of that is `unknown` rather
 * than a state a reader would act on.
 */
export const A2A_SDK_TASK_STATE_NAMES: Readonly<Record<string, A2aPublicTaskState>> = {
  TASK_STATE_SUBMITTED: "submitted",
  TASK_STATE_WORKING: "working",
  TASK_STATE_INPUT_REQUIRED: "input-required",
  TASK_STATE_AUTH_REQUIRED: "auth-required",
  TASK_STATE_COMPLETED: "completed",
  TASK_STATE_CANCELED: "canceled",
  TASK_STATE_FAILED: "failed",
  TASK_STATE_REJECTED: "rejected",
};

/** The peer's state name as one of ours. Anything else is `unknown`. */
export function mapA2aSdkTaskStateName(name: unknown): A2aPublicTaskState {
  return typeof name === "string" && name in A2A_SDK_TASK_STATE_NAMES
    ? A2A_SDK_TASK_STATE_NAMES[name]
    : normalizeA2aPublicTaskState(undefined);
}

/**
 * The text a peer actually said, out of a part list.
 *
 * Only `text` parts. A `raw` or `url` part is a file, which section 03 owns and
 * the transport never downloads, and a `data` part is structured content this
 * build has no vocabulary for -- putting either into a message's text would be
 * inventing words for the peer.
 */
export function a2aSdkPartsText(parts: readonly Part[] | undefined): string {
  if (!parts?.length) {
    return "";
  }
  const pieces: string[] = [];
  for (const part of parts) {
    if (part.content?.$case === "text" && typeof part.content.value === "string") {
      pieces.push(part.content.value);
    }
  }
  return pieces.join("\n\n").trim();
}

/**
 * Every file-shaped part in a list, as the notice shape section 03 consumes.
 *
 * `length` IS A COUNT AND IS NOT CALLED `bytes`, for the reason
 * `wire/file-metadata.ts` gives at length: the field A2A spells `bytes` is
 * base64 content, and a number of that name beside a uri is the one mapping
 * mistake that produces an invalid file part.
 */
export type A2aSdkFilePart = {
  name?: string;
  mediaType?: string;
  uri?: string;
  /** Byte LENGTH: what an Easy peer declared, or what an inline part measured. */
  length?: number;
  sha256?: string;
  contentVersion?: number;
  /** A transfer set's offer, exactly as it arrived. Read by nobody but the component's `accept()`. */
  offer?: unknown;
};

/** The set offer a part carries, when it carries one (`wire/transfer-offer.ts`). Never validated here. */
function transferOfferOf(part: Pick<Part, "metadata">): Pick<A2aSdkFilePart, "offer"> {
  const offer = readA2aWireTransferOffer(part.metadata);
  return offer === undefined ? {} : { offer };
}

/**
 * Easy's own facts off a part, when the part carries them and this build reads
 * the version they are written under.
 *
 * A malformed or too-new bag contributes NOTHING rather than a partial
 * reference: the downloader requires the length, the digest and a known version
 * together, and half of them is a reference it must refuse anyway. It refuses
 * for having nothing rather than for having the wrong thing, which is the same
 * decision arrived at one step earlier.
 */
function easyFileFacts(part: Pick<Part, "metadata">): Pick<A2aSdkFilePart, "length" | "sha256" | "contentVersion"> {
  const read = readA2aWireFileMetadata(part.metadata);
  if (!read.ok) {
    return read.observedVersion === undefined ? {} : { contentVersion: read.observedVersion };
  }
  return { length: read.file.length, sha256: read.file.sha256, contentVersion: read.file.contentVersion };
}

export function a2aSdkFileParts(parts: readonly Part[] | undefined): A2aSdkFilePart[] {
  const files: A2aSdkFilePart[] = [];
  for (const part of parts ?? []) {
    const content = part.content;
    if (!content) {
      continue;
    }
    if (content.$case === "url" && typeof content.value === "string") {
      files.push({
        ...(part.filename ? { name: part.filename } : {}),
        ...(part.mediaType ? { mediaType: part.mediaType } : {}),
        uri: content.value,
        ...easyFileFacts(part),
        ...transferOfferOf(part),
      });
      continue;
    }
    if (content.$case === "raw") {
      // The bytes are NOT carried into Easy's vocabulary here: the transport
      // never becomes a downloader (`transport/types.ts`). Only the fact that a
      // file arrived, and how big it was, cross.
      const raw = content.value as unknown;
      const size = raw instanceof Uint8Array ? raw.byteLength : undefined;
      files.push({
        ...(part.filename ? { name: part.filename } : {}),
        ...(part.mediaType ? { mediaType: part.mediaType } : {}),
        ...(size === undefined ? {} : { length: size }),
        // An inline part's own metadata is still read: a peer that sent bytes
        // AND a digest has said something checkable about them, and dropping it
        // because the bytes came the wrong way would discard the only fact that
        // could catch a mismatch.
        ...easyFileFacts(part),
      });
    }
  }
  return files;
}

/**
 * One SDK artifact as the shape a task snapshot carries.
 *
 * THE FIRST FILE-SHAPED PART AND NO OTHER. An artifact may hold several parts,
 * and an Easy share is exactly one file: taking the first is what the streaming
 * arm already does, so a polled artifact and a streamed one describe the same
 * thing rather than two readings of it. An artifact with no file part crosses as
 * its id and its name, which is honest -- the peer offered something this build
 * cannot fetch.
 */
export function a2aSdkArtifact(artifact: Pick<Artifact, "artifactId" | "name" | "parts">): A2aTaskArtifact {
  const file = a2aSdkFileParts(artifact.parts)[0];
  return {
    artifactId: artifact.artifactId,
    ...(artifact.name ? { name: artifact.name } : {}),
    ...(file?.uri ? { uri: file.uri } : {}),
    ...(file?.mediaType ? { mediaType: file.mediaType } : {}),
    ...(file?.length === undefined ? {} : { length: file.length }),
    ...(file?.sha256 ? { sha256: file.sha256 } : {}),
    ...(file?.contentVersion === undefined ? {} : { contentVersion: file.contentVersion }),
    ...(file?.offer === undefined ? {} : { offer: file.offer }),
  };
}

/** Every artifact a task reports, in the peer's own order. */
export function a2aSdkTaskArtifacts(task: Pick<Task, "artifacts">): A2aTaskArtifact[] {
  return (task.artifacts ?? []).filter((artifact) => Boolean(artifact?.artifactId)).map(a2aSdkArtifact);
}

/** A task's state, read through the SDK's own name for it. */
export function a2aSdkTaskState(task: Pick<Task, "status">, toName: (state: number) => string): A2aPublicTaskState {
  const state = task.status?.state;
  return typeof state === "number" ? mapA2aSdkTaskStateName(toName(state)) : normalizeA2aPublicTaskState(undefined);
}

/** The message a terminal status carried, when it carried one. */
export function a2aSdkStatusMessage(task: Pick<Task, "status">): Message | undefined {
  return task.status?.message ?? undefined;
}

/**
 * The protobuf name for a state of ours, or null when there is none.
 *
 * `unknown` has no name and that is the point: a state this build could not
 * classify is not a fact to tell a peer about its own task, so the caller sends
 * `TASK_STATE_UNSPECIFIED` instead of inventing one. The table is derived from
 * `A2A_SDK_TASK_STATE_NAMES` rather than written twice, so the two directions
 * cannot disagree.
 */
const TASK_STATE_NAME_BY_PUBLIC: ReadonlyMap<A2aPublicTaskState, string> = new Map(
  Object.entries(A2A_SDK_TASK_STATE_NAMES).map(([name, state]) => [state, name] as const),
);

export function a2aSdkTaskStateName(state: A2aPublicTaskState): string | null {
  return TASK_STATE_NAME_BY_PUBLIC.get(state) ?? null;
}

/** What the SDK calls a state it has not been told. */
export const A2A_SDK_TASK_STATE_UNSPECIFIED = "TASK_STATE_UNSPECIFIED";
