import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

/*
 * Tabs primitive — Figma uses two distinct visual styles:
 *
 * 1. `variant="pill"` (default) — Filter pills used on the JOBS page
 *    (All / Active / Completed / Archived). Active tab gets a navy fill
 *    with white text; inactive tabs render as ghost text. List has no
 *    background — pills float against the page bg.
 *
 * 2. `variant="underline"` — Top tab strip used on the Homepage
 *    (All / Agents / Jobs / Chat / Files). Active tab gets a navy
 *    underline + bold weight; inactive tabs are muted text.
 *
 * 3. `variant="segmented"` — Legacy shadcn look (gray background, white
 *    rounded segment for active) preserved for any call-site that
 *    relied on it.
 *
 * 4. `variant="rail"` — A vertical list of sections down the side of a
 *    large dialog (Chat settings), drawn as the sidebar's own rows: 34px
 *    rows of 14px text with 9px corners (COLUMN_ROW in nav/NavMenu.tsx),
 *    the Hover tone on hover and the selected row in the sidebar's Active
 *    tone (ui-surfaces). Give `Tabs` `orientation="vertical"` so the arrow
 *    keys run up and down. Its focus ring is the site's own, drawn inside
 *    the row as the sidebar's rows draw it (dev-skills/accessibility).
 *
 * Pass the same variant to both `TabsList` and `TabsTrigger` so the
 * list shell and the individual trigger pills coordinate styling.
 */

const Tabs = TabsPrimitive.Root;

type TabsVariant = "pill" | "underline" | "segmented" | "rail";

const tabsListVariants = cva(
  "inline-flex items-center max-w-full overflow-x-auto scrollbar-none",
  {
    variants: {
      variant: {
        pill: "gap-1.5 p-0 bg-transparent",
        underline: "gap-6 border-b border-border w-full",
        segmented: "h-10 justify-center rounded-xl bg-muted p-1 text-muted-foreground",
        rail: "flex flex-col items-stretch gap-0.5 overflow-visible",
      },
    },
    defaultVariants: { variant: "pill" },
  },
);

const tabsTriggerVariants = cva(
  "inline-flex items-center justify-center whitespace-nowrap text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        pill:
          "rounded-full px-4 py-1.5 text-muted-foreground hover:text-foreground " +
          "data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:shadow-sm",
        underline:
          "px-1 pb-3 -mb-px border-b-2 border-transparent text-muted-foreground hover:text-foreground " +
          // One weight in both states (the base's font-medium), so the selected tab's width never moves its neighbours
          // (operator, 25 Nov 2026): the colour and the underline say which is selected.
          "data-[state=active]:border-primary data-[state=active]:text-foreground",
        segmented:
          "rounded-lg px-3 py-1.5 " +
          "data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm",
        rail:
          "flex h-[34px] w-full min-w-0 justify-start gap-2.5 rounded-[9px] px-[9px] text-left font-normal text-sidebar-foreground transition-colors hover:bg-sidebar-accent " +
          "data-[state=active]:bg-sidebar-primary data-[state=active]:font-medium data-[state=active]:text-sidebar-primary-foreground " +
          "focus-visible:outline focus-visible:outline-offset-[-2px] focus-visible:ring-0 focus-visible:ring-offset-0",
      },
    },
    defaultVariants: { variant: "pill" },
  },
);

interface TabsListProps
  extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>,
    VariantProps<typeof tabsListVariants> {}

const TabsList = React.forwardRef<React.ElementRef<typeof TabsPrimitive.List>, TabsListProps>(
  ({ className, variant, ...props }, ref) => (
    <TabsPrimitive.List ref={ref} className={cn(tabsListVariants({ variant }), className)} {...props} />
  ),
);
TabsList.displayName = TabsPrimitive.List.displayName;

interface TabsTriggerProps
  extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>,
    VariantProps<typeof tabsTriggerVariants> {}

const TabsTrigger = React.forwardRef<React.ElementRef<typeof TabsPrimitive.Trigger>, TabsTriggerProps>(
  ({ className, variant, ...props }, ref) => (
    <TabsPrimitive.Trigger ref={ref} className={cn(tabsTriggerVariants({ variant }), className)} {...props} />
  ),
);
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      "mt-4 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
      className,
    )}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
export type { TabsVariant };
