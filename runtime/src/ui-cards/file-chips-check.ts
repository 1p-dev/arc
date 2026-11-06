import { isSecretPath } from "../backup/pack-files.js";
import { fileChipComponents } from "./file-chips.js";
import { checkWorkspaceRelativePath, type WorkspacePathCheck } from "./media.js";
import { readDataPath } from "./spec-fields.js";
import type { CardSpec, LocatedError } from "./types.js";

/**
 * The paths a list of files offers (`file-chips.ts`), held at `ui_show` and `ui_update` as a workspace picture's path
 * is (`checkWorkspaceRelativePath`, the one rule for a path in the card session's workspace), so a hostile path is
 * refused before it is stored and never reaches the person's screen, the answer or the tool that sends the files.
 * The canon holds the list's shape, its cap and the kept list (`checkFileChips`); this holds what only the runtime
 * can: the paths.
 */

/** The validator's `MAX_LOCATED_ERRORS`, held here as the media check holds it: `validate.ts` imports this module. */
const MAX_ERRORS = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** What to write instead of an address, in a list of files. */
const FILE_ADDRESS_HINT = 'A file you prepared is its path in the workspace your file tools use: "outbox/report.pdf".';

/**
 * One offered file's path. Past the workspace rule (relative, no step out, no encoding, no backslash, no hidden
 * name or character), it is written exactly as the workspace tools write it, since the person opens and the agent
 * sends the file by these very bytes: no leading `./` or surrounding space, and in Unicode's composed form, so a name
 * is held in one spelling. Names that only look alike (another case or width, a character that draws as nothing) are
 * the canon's to refuse (`fileListProblem`). A credential or key store by name (an auth or device store, a private key,
 * `credentials.json`: the backup's `isSecretPath`, which leaves the same files out of an archive) is never offered.
 */
export function checkFilePath(raw: unknown): WorkspacePathCheck {
  if (typeof raw !== "string") {
    return { ok: false, message: "a file is its path in the workspace", hint: FILE_ADDRESS_HINT };
  }
  const checked = checkWorkspaceRelativePath(raw, () => FILE_ADDRESS_HINT);
  if (!checked.ok) {
    return checked;
  }
  if (checked.path !== raw) {
    return { ok: false, message: "write the path as the workspace tools write it", hint: JSON.stringify(checked.path) };
  }
  if (raw.normalize("NFC") !== raw) {
    return {
      ok: false,
      message: "the path is not in Unicode's composed form (NFC)",
      hint: JSON.stringify(raw.normalize("NFC")),
    };
  }
  if (isSecretPath(raw)) {
    return {
      ok: false,
      message: "the path names a credential or key store, which a card never offers",
      hint: "Offer only the files the person asked for.",
    };
  }
  return checked;
}

/**
 * The `ui_show` and `ui_update` check: every path a list of files offers, written in the card or bound to the data,
 * passes `checkFilePath`. Errors are located in the card (`/components/3/options/0/value`, `/data/files/1/value`), at
 * most eight. A list whose shape is wrong is the canon's to refuse; what is not a list here is skipped.
 */
export function checkCardFiles(
  spec: CardSpec,
  data: Record<string, unknown>,
): { ok: true } | { ok: false; errors: LocatedError[] } {
  const errors: LocatedError[] = [];
  for (const { index, component } of fileChipComponents(spec)) {
    const options = component.options;
    const bound = isPlainObject(options) && typeof options.path === "string" ? options.path : null;
    const list: unknown = bound ? readDataPath(data, bound) : options;
    if (!Array.isArray(list)) {
      continue;
    }
    const at = bound ? `/data${bound}` : `/components/${index}/options`;
    for (const [i, option] of list.entries()) {
      const checked = checkFilePath(isPlainObject(option) ? option.value : undefined);
      if (!checked.ok) {
        errors.push({
          path: `${at}/${i}/value`,
          message: checked.message,
          ...(checked.hint ? { hint: checked.hint } : {}),
        });
        if (errors.length >= MAX_ERRORS) {
          return { ok: false, errors };
        }
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}
