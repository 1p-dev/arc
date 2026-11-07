/**
 * The pictures an email's Markdown body names (`![alt](path)`), as the send sees them. A workspace picture is written
 * relative to the chat's workspace (`media/generated/chart.png`); the email plugin embeds it in the message where it
 * stands (`cid:`), reading it under the session's roots as an attachment is read, so here a relative one is made the
 * workspace's absolute path. A picture on the web, a `data:` or `cid:` one, or an absolute path is left as written.
 */
import { resolveWorkspaceRelativeMediaPath } from "../../media/workspace-relative-path.js";

/** `![alt](src)` or `![alt](<src>)`, with an optional title; the src is group 2. */
export const MARKDOWN_PICTURE = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?((?:\s+"[^"\n]*")?)\s*\)/g;

const LEFT_AS_WRITTEN = /^(?:[a-z][a-z0-9+.-]*:|\/|~)/i;

export function absolutiseBodyPictures(markdown: string, workspaceDir: string | undefined): string {
  if (!workspaceDir?.trim() || !markdown.includes("![")) {
    return markdown;
  }
  return markdown.replace(MARKDOWN_PICTURE, (whole, alt: string, src: string, title: string) => {
    if (LEFT_AS_WRITTEN.test(src)) {
      return whole;
    }
    return `![${alt}](${resolveWorkspaceRelativeMediaPath(src, workspaceDir)}${title})`;
  });
}
