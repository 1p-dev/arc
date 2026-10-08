/**
 * Divider: a 5 % hairline with rounded ends, horizontal unless the card says
 * vertical. Built on the shadcn Separator (Radix), which keeps it decorative.
 */
import { Separator } from "@/components/ui/separator";
import { weightStyle, type ComponentProps } from "./types";

export interface DividerProps {
  axis?: "horizontal" | "vertical";
}

export default function Divider({ axis, weight }: ComponentProps<DividerProps>) {
  const orientation = axis === "vertical" ? "vertical" : "horizontal";
  return <Separator orientation={orientation} className="uc-divider" data-view="Divider" style={weightStyle(weight)} />;
}
