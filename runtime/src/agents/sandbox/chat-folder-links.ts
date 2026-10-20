import fs from "node:fs/promises";
import path from "node:path";

/**
 * Is every folder on the way from `workspaceDir` down to `relativeDir` that
 * exists a real directory, never a link? A missing tail is fine: whoever writes
 * there creates real directories.
 *
 * The folders a jailed agent's chats keep their files in (`media/inbound/`,
 * `inbox/`) and the one the web chat uploads into (`attachments/`) are trusted
 * as places: a file under them is placed, judged and deleted by where it is.
 * If one of them, or a folder on the way, were itself a link (to the gateway
 * user's home, say), each of those would act on wherever it points. Only the
 * host can plant such a link (the jail's copy is one-way), but the check is a
 * handful of `lstat`s, so placement and cleanup refuse rather than follow
 * (A4 review). The workspace root itself is not judged: an install may keep it
 * behind a link.
 */
export async function hasNoLinkOnTheWay(workspaceDir: string, relativeDir: string): Promise<boolean> {
  let current = workspaceDir;
  for (const segment of relativeDir.split("/").filter((part) => part !== "" && part !== ".")) {
    if (segment === "..") {
      return false;
    }
    current = path.join(current, segment);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!stat.isDirectory()) {
      return false;
    }
  }
  return true;
}
