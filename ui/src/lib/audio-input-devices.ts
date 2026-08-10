/**
 * Shared microphone plumbing for every capture surface -- chat voice messages
 * (`useAudioRecorder`) and live calls (`WebSocketVoiceClient`).
 *
 * It answers two questions. Which inputs can the operator choose between, and
 * which physical device should a capture be on RIGHT NOW. The second one is
 * what lets a surface notice that the operating system moved underneath it:
 * `getUserMedia` binds a track to the device that was default at acquisition
 * time and then stays there, so switching mic in the OS mid-capture does
 * nothing until somebody re-acquires. Nothing here re-acquires for you; it
 * reports the mismatch and the caller decides how to swap.
 */

/** Preference value meaning "follow whatever the OS calls default". */
export const SYSTEM_DEFAULT_INPUT_ID = "";

/**
 * Chrome lists synthetic "default"/"communications" rows that mirror a real
 * device. They are noise in a picker (the same mic appears twice) but they are
 * also the only way to learn WHICH device the OS currently prefers: the
 * synthetic row carries the chosen device's `groupId`.
 */
const SYNTHETIC_INPUT_IDS = new Set(["default", "communications"]);

/** Real, pickable microphones -- synthetic and duplicate rows removed. */
export function selectableAudioInputs(devices: readonly MediaDeviceInfo[]): MediaDeviceInfo[] {
  const seen = new Set<string>();
  const inputs: MediaDeviceInfo[] = [];
  for (const device of devices) {
    if (
      device.kind !== "audioinput" ||
      !device.deviceId ||
      SYNTHETIC_INPUT_IDS.has(device.deviceId) ||
      seen.has(device.deviceId)
    ) {
      continue;
    }
    seen.add(device.deviceId);
    inputs.push(device);
  }
  return inputs;
}

/**
 * The real device id behind the OS default, or null when this browser does not
 * expose it (Firefox and Safari publish no synthetic "default" row). Null means
 * "cannot tell" and must never be treated as "changed" -- guessing would swap
 * the mic out from under a working call.
 */
export function resolveSystemDefaultInputId(devices: readonly MediaDeviceInfo[]): string | null {
  const synthetic = devices.find(
    (device) => device.kind === "audioinput" && device.deviceId === "default",
  );
  if (!synthetic?.groupId) return null;
  const real = devices.find(
    (device) =>
      device.kind === "audioinput" &&
      device.deviceId !== "default" &&
      device.groupId === synthetic.groupId,
  );
  return real?.deviceId ?? null;
}

/**
 * Which device a capture should be using: the operator's pick when it is still
 * plugged in, otherwise the OS default. Null when neither can be established,
 * which callers read as "leave the current capture alone".
 */
export function resolveEffectiveInputId(
  devices: readonly MediaDeviceInfo[],
  preferredId: string | undefined,
): string | null {
  const preferred = preferredId?.trim() ?? "";
  if (preferred && selectableAudioInputs(devices).some((d) => d.deviceId === preferred)) {
    return preferred;
  }
  return resolveSystemDefaultInputId(devices);
}

/**
 * `ideal` rather than `exact`: a preference that names a device which has since
 * been unplugged should quietly fall back to the default, not fail the call.
 */
export function audioInputConstraints(
  preferredId: string | undefined,
  base: MediaTrackConstraints = {},
): MediaTrackConstraints {
  const preferred = preferredId?.trim() ?? "";
  return preferred ? { ...base, deviceId: { ideal: preferred } } : { ...base };
}

/** The device a live capture is actually on, per the track itself. */
export function activeInputIdOf(stream: MediaStream | null | undefined): string | null {
  const track = stream?.getAudioTracks?.()[0];
  if (!track) return null;
  const settings = typeof track.getSettings === "function" ? track.getSettings() : undefined;
  const id = settings?.deviceId?.trim();
  // A track can report the synthetic id it was opened with; that tells us
  // nothing about which physical device it landed on.
  return id && !SYNTHETIC_INPUT_IDS.has(id) ? id : null;
}

export async function listAudioInputDevices(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  try {
    return await navigator.mediaDevices.enumerateDevices();
  } catch {
    return [];
  }
}

const DEVICE_CHANGE_DEBOUNCE_MS = 300;

/**
 * Fire `onChange` whenever the set of inputs, or the OS default among them,
 * might have moved. `devicechange` covers plug/unplug and (in Chrome) a default
 * switch; the focus listener catches a default changed in system settings while
 * this tab sat in the background, which does not always raise the event.
 * Debounced because a single unplug fires several times.
 */
export function watchAudioInputDevices(onChange: () => void): () => void {
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices?.addEventListener) return () => {};

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, DEVICE_CHANGE_DEBOUNCE_MS);
  };

  mediaDevices.addEventListener("devicechange", schedule);
  window.addEventListener("focus", schedule);
  return () => {
    clearTimeout(timer);
    mediaDevices.removeEventListener("devicechange", schedule);
    window.removeEventListener("focus", schedule);
  };
}
