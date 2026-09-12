/**
 * The one answer to "what is this computer called?".
 *
 * A paired device carries two names. `displayName` is the machine's own -- the
 * hostname a companion reports, which is `host.example.com` on both of the
 * operator's PCs. `label` is what the operator called it, and it wins: that is
 * the whole reason the field exists (operator ruling 2026-09-12).
 *
 * Every surface that shows a computer to a person or to the agent reads it from
 * here -- the Devices list, `nodes devices`, `node.list`, `node.describe`, the
 * standing per-computer prompt line -- so a renamed computer cannot be one name
 * in the list and another in the prompt.
 *
 * Lives in `shared/` on purpose: the prompt builder and the agent tool must not
 * drag the pairing store into their import graph to answer a question this
 * small.
 */
export function resolveShownDeviceName(device: {
  label?: string | undefined;
  displayName?: string | undefined;
}): string | undefined {
  const label = device.label?.trim();
  if (label) {
    return label;
  }
  const displayName = device.displayName?.trim();
  return displayName || undefined;
}

/**
 * Which of these computers share a shown name with another?
 *
 * Case-insensitive, because `host.example.com` and `host.example.com` are the same
 * answer to a person looking at a list and deciding which row to remove. The
 * clash is what tells the operator a label would help; the machine id says the
 * two rows are one computer, and this says the two rows are indistinguishable
 * on screen, which is a different and more immediate problem.
 *
 * Returns the shown names that appear more than once, lowercased, so a caller
 * can flag each row with one lookup.
 */
export function findClashingDeviceNames(
  devices: Iterable<{ label?: string | undefined; displayName?: string | undefined }>,
): Set<string> {
  const seen = new Set<string>();
  const clashing = new Set<string>();
  for (const device of devices) {
    const shown = resolveShownDeviceName(device)?.toLowerCase();
    if (!shown) {
      continue;
    }
    if (seen.has(shown)) {
      clashing.add(shown);
      continue;
    }
    seen.add(shown);
  }
  return clashing;
}
