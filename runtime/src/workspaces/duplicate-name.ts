/**
 * The names a copy pasted into its own folder tries in turn, the way a file manager names a duplicate made beside its
 * original: `report (copy).pdf`, then `report (copy 2).pdf`, up to `DUPLICATE_NAME_ATTEMPTS` names. A file keeps its
 * extension last; a folder, and a name whose only dot leads it (`.env`), takes the suffix at the end.
 */
export const DUPLICATE_NAME_ATTEMPTS = 100;

export function duplicateNames(name: string, isFolder: boolean): string[] {
  const dot = isFolder ? -1 : name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  return Array.from({ length: DUPLICATE_NAME_ATTEMPTS }, (_, index) =>
    index === 0 ? `${stem} (copy)${extension}` : `${stem} (copy ${index + 1})${extension}`,
  );
}
