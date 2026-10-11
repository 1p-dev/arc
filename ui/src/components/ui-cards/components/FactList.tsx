/**
 * FactList: label and value pairs as a description list. Each label and its value
 * share a baseline; the label column is as wide as its longest label and the value
 * takes the rest, wrapping under itself, never under its label. `columns: 2` lets the
 * list draw two columns of pairs, which it does only when its own width gives each
 * column 220 px (a container query on the list's root, styles/components.css), else
 * one. A value may carry an icon and a tone; a boolean draws as a tick or a cross.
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
  // The root is the size container the columns are decided by; the list inside is the grid of pairs. With no facts the
  // root is empty, so it draws nothing, nor a heading over it (components.css).
  return (
    <div className="uc-facts-wrap" data-view="FactList" data-density={density} style={weightStyle(weight)}>
      {rows.length ? (
        <dl className="uc-facts" data-columns={cols} aria-label={accessibility?.label}>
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
      ) : null}
    </div>
  );
}
