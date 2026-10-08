/**
 * Rating: stars (DECISIONS 61), drawn as the demo's stays rating draws them:
 * one filled star, the value in the leg's weight, then the card's word for it
 * ("Excellent") and the number of reviews, muted, a word space apart as the
 * demo's place rows set them. The value is shown to one decimal and the count
 * grouped, both in the reader's own number format; the scale is said only
 * when it is not the canon's five stars ("8.6/10"), and always to a screen
 * reader. A bound value outside the scale is held to it; one that is not a
 * number draws nothing, as an empty badge does. Nothing moves.
 */
import { RATING_DEFAULT_SCALE } from "../host/canon";
import { iconFor } from "./icons";
import { weightStyle, type ComponentProps } from "./types";

export interface RatingProps {
  value: number;
  count?: number;
  label?: string;
  scale?: number;
}

/** A number, from a number or a numeric string (a bound value may be either); NaN otherwise. */
function numberOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

const ONE_DECIMAL = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const GROUPED = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export default function Rating({ value, count, label, scale, accessibility, weight }: ComponentProps<RatingProps>) {
  const top = typeof scale === "number" && Number.isInteger(scale) && scale >= 1 ? scale : RATING_DEFAULT_SCALE;
  const raw = numberOf(value);
  if (!Number.isFinite(raw)) return null;
  const shown = ONE_DECIMAL.format(Math.min(Math.max(raw, 0), top));
  const reviews = numberOf(count);
  const word = typeof label === "string" ? label.trim() : "";
  const Star = iconFor("star");
  const named = Boolean(accessibility?.label);
  return (
    <span
      className="uc-rating"
      data-view="Rating"
      style={weightStyle(weight)}
      role={named ? "img" : undefined}
      aria-label={accessibility?.label}
      title={accessibility?.description}
    >
      {Star ? <Star className="uc-icon uc-rating-star" data-size="sm" aria-hidden="true" strokeWidth={2} /> : null}
      <span className="uc-rating-value uc-tnum">
        {shown}
        {top === RATING_DEFAULT_SCALE ? <span className="uc-sr">/{top}</span> : <span className="uc-rating-scale">/{top}</span>}
      </span>
      {word ? <span className="uc-rating-label">{word}</span> : null}
      {Number.isFinite(reviews) && reviews >= 0 ? <span className="uc-rating-count uc-tnum">({GROUPED.format(reviews)})</span> : null}
    </span>
  );
}
