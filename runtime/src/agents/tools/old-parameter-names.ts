/**
 * A tool parameter sent under the name it had before a rename, read as the
 * new one, so an agent on an older skill or an older pinned copy keeps working
 * while the schema the model is sent carries one name. A tool's own
 * `prepareArguments` runs before the unknown-parameter check
 * (`prepareCheckedToolArguments` in `tool-arguments.ts`), so a name mapped here
 * is never refused.
 *
 * `renamed` maps each old name to its new one. An old name sent with the new
 * one at the same value is dropped; at a different value both are left as
 * sent, and the check refuses the old one by name. Pure: the arguments come
 * back unchanged when no old name is in them.
 */
export function readOldParameterNames(args: unknown, renamed: Readonly<Record<string, string>>): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const record = args as Record<string, unknown>;
  let read: Record<string, unknown> | null = null;
  for (const [oldName, newName] of Object.entries(renamed)) {
    const value = record[oldName];
    if (value === undefined || (record[newName] !== undefined && record[newName] !== value)) {
      continue;
    }
    read ??= { ...record };
    delete read[oldName];
    read[newName] = value;
  }
  return read ?? args;
}
