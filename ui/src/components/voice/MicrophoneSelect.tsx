import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SYSTEM_DEFAULT_INPUT_ID,
  SYSTEM_DEFAULT_INPUT_VALUE as SYSTEM_DEFAULT_VALUE,
} from "@/lib/audio-input-devices";
import { cn } from "@/lib/utils";

interface MicrophoneSelectProps {
  devices: MediaDeviceInfo[];
  /** Stored preference. Empty follows the OS default. */
  value: string;
  onChange: (deviceId: string) => void;
  className?: string;
}

/** Microphone chooser shared by the recorder options panel and live calls. */
export function MicrophoneSelect({ devices, value, onChange, className }: MicrophoneSelectProps) {
  // A stored device that has since been unplugged shows as the default rather
  // than as a blank trigger; capture falls back the same way.
  const selected = value && devices.some((device) => device.deviceId === value)
    ? value
    : SYSTEM_DEFAULT_VALUE;

  return (
    <Select
      value={selected}
      onValueChange={(next) => {
        onChange(next === SYSTEM_DEFAULT_VALUE ? SYSTEM_DEFAULT_INPUT_ID : next);
      }}
    >
      <SelectTrigger aria-label="Microphone" className={cn("h-9 rounded-lg text-xs", className)}>
        <SelectValue placeholder="System default" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={SYSTEM_DEFAULT_VALUE}>System default</SelectItem>
        {devices.map((device, index) => (
          <SelectItem key={device.deviceId} value={device.deviceId}>
            {device.label.trim() || `Microphone ${index + 1}`}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
