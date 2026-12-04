/**
 * Target / quota progress meter (T-1204 / D-1204, registered inline in `registry-a.ts`).
 *
 * Calls canon's `readMeter` directly and returns `null` when absent or invalid so optional meter slots inside repeated
 * `Grid` tiles collapse cleanly (empty-section rule). Renders a 6 px rounded track, tone-coloured fill proportional to
 * `fillRatio`, an automatic 2 px × 12 px vertical threshold tick at `tickRatio` (marking `target`, or marking `max`
 * automatically when `value > max`), an optional footer line (`label` left, `targetLabel` right nowrap), and semantic
 * `role="meter"` ARIA attributes without inventing English words.
 */
import { readMeter, type MeterReading, type Tone } from "../host/canon";
import { weightStyle, type ComponentProps } from "./types";

export interface MeterProps {
  value?: number;
  max?: number;
  target?: number;
  tone?: Tone;
  label?: string;
  targetLabel?: string;
}

const toPercent = (ratio: number): string => `${Math.round(ratio * 10000) / 100}%`;

/** Language-neutral `aria-valuetext` combining percent with any card-supplied labels without duplicating a bare percent. */
function meterValueText(reading: MeterReading): string {
  const pct = `${reading.percent}%`;
  const { label, targetLabel } = reading;
  if (label && targetLabel) {
    return targetLabel === pct ? `${label} (${targetLabel})` : `${pct} · ${label} (${targetLabel})`;
  }
  if (label) return `${pct} · ${label}`;
  if (targetLabel) return targetLabel === pct ? pct : `${pct} · ${targetLabel}`;
  return pct;
}

export function Meter({ value, max, target, tone, label, targetLabel, accessibility, weight }: ComponentProps<MeterProps>) {
  const reading = readMeter({ value, max, target, tone, label, targetLabel });
  if (!reading) return null;

  const valueText = meterValueText(reading);
  const ariaLabel = accessibility?.label ?? (reading.label || undefined);

  return (
    <div
      className="uc-meter"
      data-view="Meter"
      data-tone={reading.tone}
      data-exceeded={reading.exceeded ? "true" : undefined}
      role="meter"
      aria-valuenow={reading.value}
      aria-valuemin={0}
      aria-valuemax={reading.max}
      aria-valuetext={valueText}
      aria-label={ariaLabel}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <div className="uc-meter-track" aria-hidden="true">
        <div className="uc-meter-fill" style={{ width: toPercent(reading.fillRatio) }} />
        {reading.tickRatio !== null ? <div className="uc-meter-tick" style={{ left: toPercent(reading.tickRatio) }} /> : null}
      </div>
      {reading.label || reading.targetLabel ? (
        <div className="uc-meter-meta">
          {reading.label ? <span className="uc-meter-label">{reading.label}</span> : <span />}
          {reading.targetLabel ? <span className="uc-meter-target">{reading.targetLabel}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export default Meter;
