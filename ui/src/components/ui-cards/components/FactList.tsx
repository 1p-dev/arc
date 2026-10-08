/**
 * FactList: label and value pairs as a description list, two columns of pairs
 * when the card asks for it and the container is wide enough. A value may
 * carry an icon and a tone; a boolean draws as a tick or a cross.
 */
import { Check, X } from "lucide-react";
import { iconFor } from "./icons";
import { toneOf, weightStyle, type ComponentProps, type Tone } from "./types";

export interface Fact {
  label: string;
  value: unknown;
  icon?: string;
  tone?: Tone;
}

export interface FactListProps {
  facts: Fact[];
  columns?: number;
}

function FactValue({ value }: { value: unknown }) {
  if (value === true) return <Check className="uc-icon" data-size="sm" aria-label="Yes" role="img" />;
  if (value === false) return <X className="uc-icon" data-size="sm" aria-label="No" role="img" />;
  if (value == null) return <span className="uc-text" data-tone="neutral">{"—"}</span>;
  if (typeof value === "number") return <span className="uc-tnum">{value.toLocaleString()}</span>;
  if (typeof value === "string") return <span>{value}</span>;
  if (Array.isArray(value)) return <span>{value.map((item) => (typeof item === "string" || typeof item === "number" ? String(item) : JSON.stringify(item))).join(", ")}</span>;
  return <span>{JSON.stringify(value)}</span>;
}

export default function FactList({ facts, columns, accessibility, weight, density }: ComponentProps<FactListProps>) {
  const rows = Array.isArray(facts) ? facts.filter((fact) => fact && typeof fact === "object" && typeof fact.label === "string") : [];
  const cols = columns === 2 ? "2" : undefined;
  return (
    <dl className="uc-facts" data-view="FactList" data-columns={cols} data-density={density} style={weightStyle(weight)} aria-label={accessibility?.label}>
      {rows.map((fact, index) => {
        const Glyph = typeof fact.icon === "string" ? iconFor(fact.icon) : null;
        return (
          <div key={index} style={{ display: "contents" }}>
            <dt>{fact.label}</dt>
            <dd data-tone={toneOf(fact.tone)}>
              {Glyph ? <Glyph className="uc-icon" data-size="sm" aria-hidden="true" strokeWidth={2} /> : null}
              <FactValue value={fact.value} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
