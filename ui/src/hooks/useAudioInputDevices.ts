import { useEffect, useState } from "react";

import {
  listAudioInputDevices,
  selectableAudioInputs,
  watchAudioInputDevices,
} from "@/lib/audio-input-devices";

/**
 * The microphones this browser can offer, kept current as devices come and go.
 *
 * Enumeration is deferred until `enabled` so a closed picker holds no
 * subscription. Labels are only populated once microphone permission has been
 * granted, which is why callers show this after a capture has started (a live
 * call) or accept unnamed rows before then.
 */
export function useAudioInputDevices(enabled = true): MediaDeviceInfo[] {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;

    const refresh = () => {
      void listAudioInputDevices().then((found) => {
        if (active) setDevices(selectableAudioInputs(found));
      });
    };

    refresh();
    const stopWatching = watchAudioInputDevices(refresh);
    return () => {
      active = false;
      stopWatching();
    };
  }, [enabled]);

  return devices;
}
