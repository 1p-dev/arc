import { describe, expect, it } from "vitest";

import {
  activeInputIdOf,
  audioInputConstraints,
  resolveEffectiveInputId,
  resolveSystemDefaultInputId,
  selectableAudioInputs,
} from "@/lib/audio-input-devices";

function device(partial: Partial<MediaDeviceInfo>): MediaDeviceInfo {
  return {
    deviceId: "",
    groupId: "",
    kind: "audioinput",
    label: "",
    toJSON: () => ({}),
    ...partial,
  } as MediaDeviceInfo;
}

/** Chrome's shape: a synthetic "default" row mirroring one of the real rows. */
const CHROME_DEVICES = [
  device({ deviceId: "default", groupId: "group-usb", label: "Default - USB mic" }),
  device({ deviceId: "usb-mic", groupId: "group-usb", label: "USB mic" }),
  device({ deviceId: "built-in", groupId: "group-internal", label: "Built-in mic" }),
  device({ deviceId: "speakers", groupId: "group-internal", kind: "audiooutput", label: "Speakers" }),
];

describe("selectableAudioInputs", () => {
  it("drops synthetic rows, outputs and duplicates", () => {
    const inputs = selectableAudioInputs([...CHROME_DEVICES, ...CHROME_DEVICES]);
    expect(inputs.map((d) => d.deviceId)).toEqual(["usb-mic", "built-in"]);
  });
});

describe("resolveSystemDefaultInputId", () => {
  it("follows the synthetic default row to the real device", () => {
    expect(resolveSystemDefaultInputId(CHROME_DEVICES)).toBe("usb-mic");
  });

  it("moves when the OS default moves", () => {
    const switched = [
      device({ deviceId: "default", groupId: "group-internal", label: "Default - Built-in mic" }),
      ...CHROME_DEVICES.slice(1),
    ];
    expect(resolveSystemDefaultInputId(switched)).toBe("built-in");
  });

  it("is null where the browser hides it, so callers never guess", () => {
    // Firefox and Safari publish no synthetic row.
    expect(resolveSystemDefaultInputId(CHROME_DEVICES.slice(1))).toBeNull();
  });
});

describe("resolveEffectiveInputId", () => {
  it("keeps the operator's pick while it is plugged in", () => {
    expect(resolveEffectiveInputId(CHROME_DEVICES, "built-in")).toBe("built-in");
  });

  it("falls back to the OS default once the pick disappears", () => {
    expect(resolveEffectiveInputId(CHROME_DEVICES, "unplugged-headset")).toBe("usb-mic");
  });

  it("uses the OS default when there is no pick", () => {
    expect(resolveEffectiveInputId(CHROME_DEVICES, "")).toBe("usb-mic");
  });
});

describe("audioInputConstraints", () => {
  it("asks for a preferred device without making it mandatory", () => {
    expect(audioInputConstraints("usb-mic", { echoCancellation: true })).toEqual({
      echoCancellation: true,
      deviceId: { ideal: "usb-mic" },
    });
  });

  it("makes an explicit choice binding, so the browser cannot hand back the open device", () => {
    expect(audioInputConstraints("usb-mic", {}, "exact")).toEqual({
      deviceId: { exact: "usb-mic" },
    });
  });

  it("omits the constraint entirely when following the default", () => {
    expect(audioInputConstraints("", { echoCancellation: true })).toEqual({
      echoCancellation: true,
    });
  });
});

describe("activeInputIdOf", () => {
  function streamWith(settings: MediaTrackSettings | undefined): MediaStream {
    return {
      getAudioTracks: () => [{ getSettings: () => settings } as MediaStreamTrack],
    } as unknown as MediaStream;
  }

  it("reports the physical device a live track landed on", () => {
    expect(activeInputIdOf(streamWith({ deviceId: "usb-mic" }))).toBe("usb-mic");
  });

  it("treats a synthetic id as unknown rather than as a device", () => {
    expect(activeInputIdOf(streamWith({ deviceId: "default" }))).toBeNull();
  });

  it("handles a missing stream or settings", () => {
    expect(activeInputIdOf(null)).toBeNull();
    expect(activeInputIdOf(streamWith(undefined))).toBeNull();
  });
});
