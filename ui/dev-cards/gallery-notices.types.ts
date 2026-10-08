import type { ReactNode } from "react";

/** One case of the notices gallery: a widget as the app draws it, where it lives, and how the shooter frames it. */
export type NoticeCase = {
  id: string;
  group: string;
  /** The component and file:line it is drawn from. */
  where: string;
  node: ReactNode;
  /** Drawn in the chat column between two lines of reply text. */
  thread?: boolean;
  /** A modal: the shooter frames the dialog, not the section. */
  dialog?: boolean;
  /** A toaster: the shooter frames the toaster's region. */
  toaster?: "sonner" | "radix";
};
