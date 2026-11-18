/**
 * The longest device label, in characters after trimming: the operator's own
 * name, and a numbered one the pairing store gives. The standing line shows a
 * name up to this length whole, so the name it shows is the name `node` takes.
 */
export const DEVICE_LABEL_MAX_CHARS = 64;

/**
 * The one answer to "what is this computer called?".
 *
 * A paired device carries two names. `displayName` is the machine's own -- the
 * hostname a companion reports, which is `host.example.com` on both of the
 * operator's PCs, or `Brave on Windows` on every Brave the extension pairs.
 * `label` is what the device is called on this instance, and it wins: the
 * operator's own name for it, or the numbered name the pairing store gave a
 * second device that would otherwise have shown the same name as the first
 * (`infra/device-pairing.ts`, operator ruling 2026-11-17).
 *
 * Every surface that shows a computer to a person or to the agent reads it from
 * here -- the Devices list, `nodes devices`, `node.list`, `node.describe`, the
 * standing per-computer prompt line, and the `node` a tool call names
 * (`shared/node-match.ts`) -- so a computer cannot be one name in the list,
 * another in the prompt and a third to the resolver.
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
 * When two device names are the same name: case, spacing and punctuation
 * aside, in any script. Combining marks are part of a letter (a Devanagari
 * vowel sign, a diacritic left after case folding), never a separator.
 *
 * This is the key `node` resolves a name by, so it is also the key two paired
 * devices may not share: two names that differ only in ways the resolver
 * ignores would make one of them unreachable by name. A name with no letters or
 * digits at all is compared as written, lowercased, rather than collapsing to
 * an empty key every such name would share.
 */
export function deviceNameKey(name: string): string {
  const key = name
    .normalize("NFKC")
    .toLowerCase()
    // Format characters (zero-width, bidirectional marks) are dropped, as the
    // standing line drops them, so the name it shows keys the same.
    .replace(/\p{Cf}+/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return key || name.trim().toLowerCase();
}

type NamedDevice = { deviceId: string; label?: string | undefined; displayName?: string | undefined };

/** The name of another device this name would show as, if any. */
export function deviceNameTakenBy(name: string, others: Iterable<NamedDevice>, deviceId: string): string | undefined {
  const key = deviceNameKey(name);
  for (const other of others) {
    if (other.deviceId === deviceId) {
      continue;
    }
    const shown = resolveShownDeviceName(other);
    if (shown && deviceNameKey(shown) === key) {
      return shown;
    }
  }
  return undefined;
}

/**
 * The label that keeps this device's shown name its own among `others`.
 *
 * Its current label when its shown name is already unique, which is what makes
 * a name stable once given: only the device whose name WOULD clash is renamed
 * here, and forgetting a device renames nothing. Otherwise the shown name with
 * the lowest free number, `Brave on Windows (2)`, the way a file manager names a
 * second copy (`numberedDeviceName`). Which of two devices is the one renamed is
 * the caller's to decide (`infra/paired-device-names.ts`).
 */
export function uniqueDeviceLabel(
  device: NamedDevice,
  others: Iterable<NamedDevice>,
  maxChars: number,
): string | undefined {
  const shown = resolveShownDeviceName(device);
  const rest = [...others].filter((other) => other.deviceId !== device.deviceId);
  if (!shown || !deviceNameTakenBy(shown, rest, device.deviceId)) {
    return device.label;
  }
  for (let n = 2; ; n += 1) {
    const candidate = numberedDeviceName(shown, n, maxChars);
    if (!deviceNameTakenBy(candidate, rest, device.deviceId)) {
      return candidate;
    }
  }
}

/**
 * The name with the number `n` the store gives it, `Brave on Windows (2)`. A
 * number the name already ends in is replaced rather than stacked, and the name
 * is cut short where the number would take it past `maxChars`.
 */
export function numberedDeviceName(name: string, n: number, maxChars: number): string {
  const base = name.replace(/\s*\(\d+\)$/, "") || name;
  const suffix = ` (${n})`;
  return `${base.slice(0, Math.max(1, maxChars - suffix.length)).trimEnd()}${suffix}`;
}
