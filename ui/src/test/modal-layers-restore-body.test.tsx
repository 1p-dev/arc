/** @vitest-environment jsdom */

/**
 * The body takes presses again once every modal layer is gone, in whichever order they went (react-dismissable-layer
 * 1.1.12). A menu that fades out stays mounted and stops blocking the page; before 1.1.12, a dialog that went away
 * under it left the body at pointer-events none until a reload.
 */
import { DismissableLayer } from "@radix-ui/react-dismissable-layer";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

/** A dialog and a menu in it: "closing" is the menu's fade, mounted but no longer blocking. */
function Layers({ dialog, menu }: { dialog: boolean; menu: "open" | "closing" | "gone" }) {
  return (
    <>
      {dialog ? <DismissableLayer key="dialog" disableOutsidePointerEvents /> : null}
      {menu === "gone" ? null : <DismissableLayer key="menu" disableOutsidePointerEvents={menu === "open"} />}
    </>
  );
}

const body = () => document.body.style.pointerEvents;

afterEach(() => {
  cleanup();
  document.body.style.pointerEvents = "";
});

describe("the body's pointer-events and modal layers", () => {
  it("come back when the dialog goes while the menu in it is still fading", () => {
    const { rerender } = render(<Layers dialog menu="gone" />);
    rerender(<Layers dialog menu="open" />);
    expect(body()).toBe("none");
    rerender(<Layers dialog menu="closing" />);
    rerender(<Layers dialog={false} menu="closing" />);
    rerender(<Layers dialog={false} menu="gone" />);
    expect(body()).toBe("");
  });

  it("stay none while the dialog is open, the menu fading or gone", () => {
    const { rerender } = render(<Layers dialog menu="gone" />);
    rerender(<Layers dialog menu="open" />);
    rerender(<Layers dialog menu="closing" />);
    expect(body()).toBe("none");
    rerender(<Layers dialog menu="gone" />);
    expect(body()).toBe("none");
    rerender(<Layers dialog={false} menu="gone" />);
    expect(body()).toBe("");
  });

  // The list of open layers lives in the module: a second copy has a list of its own and they restore over each other.
  it("are kept by one copy of the library", () => {
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, unknown> };
    const copies = Object.keys(lock.packages).filter((name) => name.endsWith("node_modules/@radix-ui/react-dismissable-layer"));
    expect(copies).toEqual(["node_modules/@radix-ui/react-dismissable-layer"]);
  });
});
