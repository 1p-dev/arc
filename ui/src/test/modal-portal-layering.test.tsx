import { cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

afterEach(cleanup);

const modalCases: Array<{
  name: string;
  contentRole: "alertdialog" | "dialog";
  title: string;
  renderModal: () => ReactElement;
}> = [
  {
    name: "alert dialog",
    contentRole: "alertdialog",
    title: "Alert title",
    renderModal: () => (
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Alert title</AlertDialogTitle>
          <AlertDialogDescription>Alert description</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    ),
  },
  {
    name: "dialog",
    contentRole: "dialog",
    title: "Dialog title",
    renderModal: () => (
      <Dialog open>
        <DialogContent>
          <DialogTitle>Dialog title</DialogTitle>
          <DialogDescription>Dialog description</DialogDescription>
        </DialogContent>
      </Dialog>
    ),
  },
  {
    name: "sheet",
    contentRole: "dialog",
    title: "Sheet title",
    renderModal: () => (
      <Sheet open>
        <SheetContent>
          <SheetTitle>Sheet title</SheetTitle>
          <SheetDescription>Sheet description</SheetDescription>
        </SheetContent>
      </Sheet>
    ),
  },
  {
    name: "drawer",
    contentRole: "dialog",
    title: "Drawer title",
    renderModal: () => (
      <Drawer open>
        <DrawerContent>
          <DrawerTitle>Drawer title</DrawerTitle>
          <DrawerDescription>Drawer description</DrawerDescription>
        </DrawerContent>
      </Drawer>
    ),
  },
];

describe("modal portal layering", () => {
  it.each(modalCases)("keeps the $name content above its overlay in one portal layer", ({
    contentRole,
    title,
    renderModal,
  }) => {
    render(renderModal());

    const content = screen.getByRole(contentRole, { name: title });
    const layer = content.closest("[data-player-one-modal-layer]");

    expect(layer).not.toBeNull();
    expect(layer).toHaveClass("pointer-events-none", "fixed", "inset-0", "z-50", "isolate");
    expect(layer?.children).toHaveLength(2);
    expect(layer?.firstElementChild).toHaveClass("pointer-events-auto", "z-0");
    expect(content).toHaveClass("pointer-events-auto", "z-10");
  });
});
