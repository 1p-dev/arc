import path from "node:path";

/** A path that points into the places a chat's files are kept: `media/inbound/` or `attachments/`. */
const ATTACHMENT_AREA_RE = /(^|\/)(?:media\/inbound|attachments)(?:\/|$)/;

/**
 * The advice a file tool adds when it cannot find a path that points into a
 * chat's attachment folders, so a wrong first guess is corrected in one step.
 *
 * A chat's files are kept in the workspace the agent works in: a channel's
 * under `media/inbound/`, a web upload under `attachments/`, and each message
 * names its file's path there (the inbound media entry, the manifest). A model
 * that guessed instead, on mai on 2026-10-02 after reading the media store's
 * path beside the hint about blocked absolute paths, got a bare "not found"
 * and guessed again. Keyed on the path's shape, the runtime's own folder
 * layout, never on words.
 */
export function chatAttachmentLocationHint(reference: string, workspaceRoot?: string): string | undefined {
  if (!ATTACHMENT_AREA_RE.test(reference.replace(/\\/g, "/"))) {
    return undefined;
  }
  const where = workspaceRoot?.trim()
    ? ` (${path.join(workspaceRoot, "media", "inbound")} and ${path.join(workspaceRoot, "attachments")})`
    : "";
  return (
    `Files sent in a chat are kept in this workspace: media/inbound/ for a file from a channel, ` +
    `attachments/ for an upload in the web chat${where}. The message names each file's path there; ` +
    `pass that path exactly as written.`
  );
}
