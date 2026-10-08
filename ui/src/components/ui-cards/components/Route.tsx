/**
 * Route: a journey line (DECISIONS 61), drawn as the demo's flight row draws
 * its leg. The start and the end sit at the two ends, each a label (a time, a
 * place) in the leg's weight with what sits under it (an airport, a station)
 * muted beneath; a hairline runs between them with the duration above it, a
 * dot on it for each stop, the stops' label under it and the vehicle's icon at
 * its far end. Flights, trains, ferries, deliveries.
 *
 * The line's three rows are always reserved, so routes listed one under
 * another keep their ends and lines level whether or not each says a duration
 * or a stop. The stops are read by the canon's `readRouteStops`, the same
 * reading a channel gives them: a count draws dots and writes no words the
 * card did not send; a label is written as sent, and one that starts with its
 * count ("1 stop") draws the dots too. Nothing moves, so there is nothing to
 * reduce for reduced motion.
 */
import { readRouteStops, type RouteEnd } from "../host/canon";
import { iconFor } from "./icons";
import { weightStyle, type ComponentProps } from "./types";

export interface RouteProps {
  from: RouteEnd | string;
  to: RouteEnd | string;
  duration?: string;
  stops?: string | number;
  icon?: string;
}

/** The most dots a line carries: past three a dot is not a count anyone reads. */
const MAX_DOTS = 3;

/** A string or number as text; anything else as nothing. */
function words(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** An end as the card holds it: `{ label, sublabel }`, or a bare label (a bound value may be either). */
function endOf(value: unknown): { label: string; sublabel: string } {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const end = value as Record<string, unknown>;
    return { label: words(end.label), sublabel: words(end.sublabel) };
  }
  return { label: words(value), sublabel: "" };
}

function End({ side, value }: { side: "from" | "to"; value: unknown }) {
  const { label, sublabel } = endOf(value);
  return (
    <span className="uc-route-end" data-end={side}>
      <span className="uc-route-label uc-tnum">{label}</span>
      {sublabel ? <span className="uc-route-sub">{sublabel}</span> : null}
    </span>
  );
}

export default function Route({ from, to, duration, stops, icon, accessibility, weight }: ComponentProps<RouteProps>) {
  const read = readRouteStops(stops);
  const dots = Math.min(read?.count ?? 0, MAX_DOTS);
  const Glyph = typeof icon === "string" ? iconFor(icon) : null;
  const named = Boolean(accessibility?.label);
  return (
    <div
      className="uc-route"
      data-view="Route"
      style={weightStyle(weight)}
      role={named ? "img" : undefined}
      aria-label={accessibility?.label}
      title={accessibility?.description}
    >
      <End side="from" value={from} />
      <span className="uc-route-line">
        <span className="uc-route-note uc-tnum">{words(duration)}</span>
        <span className="uc-route-track" aria-hidden="true">
          <span className="uc-route-bar">
            {Array.from({ length: dots }, (_, index) => (
              <span key={index} className="uc-route-dot uc-round" style={{ left: `${((index + 1) * 100) / (dots + 1)}%` }} />
            ))}
          </span>
          {Glyph ? (
            <span className="uc-route-icon" data-icon={icon}>
              <Glyph className="uc-icon" data-size="sm" strokeWidth={2} />
            </span>
          ) : null}
        </span>
        <span className="uc-route-note">{read?.label ?? ""}</span>
      </span>
      <End side="to" value={to} />
    </div>
  );
}
