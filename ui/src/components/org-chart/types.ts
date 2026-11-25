import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/**
 * One node of an org chart: what it is called and says, the face or icon it wears, and the nodes under it. The chart
 * takes a tree of these and knows nothing of what they stand for (a team's members once; an arc's divisions next).
 */
export type OrgChartNode = {
  id: string;
  /** The node's name, cut short in the node and written whole in its popup. */
  label: string;
  /** A line under the name in the node (a title, a role). */
  sublabel?: string;
  /** The popup's line under the name; the sublabel when not given. */
  detail?: string;
  /** Written in the warning tone, as a missing agent's role is. */
  warning?: boolean;
  /** A face: an image or any element, which the chart sizes and rounds. */
  face?: ReactNode;
  /** An icon, when there is no face. With neither, the node wears its name's first letter. */
  icon?: LucideIcon;
  /**
   * What the node stands for, when it is not one person or chat: a division wears a division mark, not a letter; "more"
   * is the group of the nodes left out (an arc's older chats), which shows `count` in its face and opens them in place.
   */
  kind?: "division" | "more";
  /** On a "more" node: how many it stands for, written in its face. */
  count?: number;
  /** A short tag on the face's corner (a few letters), telling apart nodes that share one face. */
  badge?: string;
  /** The nodes under this one, in order. */
  children?: OrgChartNode[];
};
