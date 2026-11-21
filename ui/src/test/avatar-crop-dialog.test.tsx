import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <>{children}</> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

vi.mock("@/components/ui/slider", () => ({
  Slider: () => <div role="slider" aria-label="Zoom" />,
}));

import { AvatarCropDialog } from "@/components/AvatarCropDialog";

interface CanvasRecord {
  width: number;
  height: number;
  drawImage: ReturnType<typeof vi.fn>;
}

const canvases: CanvasRecord[] = [];

beforeEach(() => {
  canvases.length = 0;
  vi.stubGlobal("Image", class {
    naturalWidth = 1527;
    naturalHeight = 365;
    onload: (() => void) | null = null;
    private value = "";

    set src(value: string) {
      this.value = value;
      queueMicrotask(() => this.onload?.());
    }

    get src() {
      return this.value;
    }
  });
  vi.stubGlobal("OffscreenCanvas", class {
    readonly drawImage = vi.fn();

    constructor(public width: number, public height: number) {
      canvases.push({ width, height, drawImage: this.drawImage });
    }

    getContext() {
      return { drawImage: this.drawImage };
    }

    async convertToBlob() {
      return new Blob(["png"], { type: "image/png" });
    }
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:wide-logo"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AvatarCropDialog image output modes", () => {
  it("keeps the full image proportions in raw mode and can switch to square crop", async () => {
    const onConfirmBlob = vi.fn();
    render(
      <AvatarCropDialog
        file={new File(["logo"], "wide-logo.png", { type: "image/png" })}
        mode="raw"
        allowModeChange
        viewportSize={360}
        onConfirmBlob={onConfirmBlob}
        onCancel={vi.fn()}
      />,
    );

    const viewport = await screen.findByLabelText("Image preview");
    await waitFor(() => {
      expect(viewport).toHaveStyle({ width: "360px", height: "86px" });
    });
    expect(screen.queryByRole("slider", { name: "Zoom" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onConfirmBlob).toHaveBeenCalledTimes(1));
    expect(canvases[0]).toMatchObject({ width: 1024, height: 245 });
    expect(canvases[0].drawImage).toHaveBeenCalledWith(
      expect.anything(),
      0,
      0,
      1527,
      365,
      0,
      0,
      1024,
      245,
    );

    fireEvent.click(screen.getByRole("button", { name: "Crop square" }));
    expect(screen.getByRole("slider", { name: "Zoom" })).toBeInTheDocument();
    expect(viewport).toHaveStyle({ width: "360px", height: "360px" });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onConfirmBlob).toHaveBeenCalledTimes(2));
    expect(canvases[1]).toMatchObject({ width: 1024, height: 1024 });
  });
});
