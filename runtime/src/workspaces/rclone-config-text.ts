/**
 * Changing one remote's section in the text of an rclone config file.
 *
 * Only the lines of the section named are replaced or taken out; every other
 * character is given back as it was. Rendering the whole file again from its
 * parsed sections (`parseRcloneConfig`) would drop whatever the parser skips:
 * comments, odd lines, a repeated key.
 */

/** The name a `[section]` line opens, "" for `[]`, or undefined for any other line. */
export function rcloneSectionNameOf(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : undefined;
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return !trimmed || trimmed.startsWith("#") || trimmed.startsWith(";");
}

/**
 * Whether rclone encrypted the file (`rclone config encryption set`). It then
 * has no section to be seen, so it reads as an empty config and is not one.
 */
export function isEncryptedRcloneConfig(text: string): boolean {
  const first = text.split("\n").find((line) => !isBlankOrComment(line));
  return first?.trim().startsWith("RCLONE_ENCRYPT_") ?? false;
}

/** `text` with `block` (whole lines, ending in a newline) after it, one blank line between them. */
export function appendRcloneConfigBlock(text: string, block: string): string {
  if (!text) {
    return block;
  }
  const ended = text.endsWith("\n") ? text : `${text}\n`;
  return /\n\r?\n$/.test(ended) ? `${ended}${block}` : `${ended}\n${block}`;
}

/**
 * `text` with the section `name` replaced by `block`, or taken out when `block`
 * is null, and whether there was one. A section runs from its header to its
 * last key: comments after that may belong to the next section and are kept. A
 * name that has more than one section keeps none of the old ones, so a removed
 * remote leaves no secret behind.
 */
export function replaceRcloneConfigSection(
  text: string,
  name: string,
  block: string | null,
): { text: string; found: boolean } {
  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const kept: string[] = [];
  let found = false;
  let index = 0;
  while (index < lines.length) {
    if (rcloneSectionNameOf(lines[index]) !== name) {
      kept.push(lines[index]);
      index += 1;
      continue;
    }
    let end = index + 1;
    for (let next = end; next < lines.length && rcloneSectionNameOf(lines[next]) === undefined; next += 1) {
      if (!isBlankOrComment(lines[next])) {
        end = next + 1;
      }
    }
    if (block !== null && !found) {
      kept.push(block);
    } else {
      while (end < lines.length && !lines[end].trim()) {
        end += 1;
      }
    }
    found = true;
    index = end;
  }
  return { text: kept.join(""), found };
}
