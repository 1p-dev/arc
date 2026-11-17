import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cropState = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
const state = vi.hoisted(() => ({ update: (() => Promise.resolve()) as (patch: Record<string, unknown>) => Promise<void> }));

vi.mock("@/components/AvatarCropDialog", () => ({
  AvatarCropDialog: (props: Record<string, unknown>) => {
    cropState.props = props;
    return <div data-testid="image-dialog" />;
  },
}));

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: {
      siteName: "Arc",
      siteDescription: "AI agent orchestration platform",
      hasSiteLogo: true,
      hasSiteIcon: false,
    },
    update: (patch: Record<string, unknown>) => state.update(patch),
    siteLogoUrl: "/__branding__/logo.png",
    siteIconUrl: undefined,
  }),
}));

import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";

beforeEach(() => {
  cropState.props = null;
});

describe("BrandingSettingsForm image handling", () => {
  it("does not show the unused logo-size control", () => {
    render(<BrandingSettingsForm />);

    expect(screen.queryByText("Logo size")).not.toBeInTheDocument();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  it("keeps display-logo uploads in locked raw mode", async () => {
    render(<BrandingSettingsForm />);

    fireEvent.change(screen.getByLabelText("Display logo image file"), {
      target: { files: [new File(["logo"], "wide-logo.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(cropState.props?.file).toBeInstanceOf(File));
    expect(cropState.props?.mode).toBe("raw");
    expect(cropState.props?.allowModeChange).toBe(false);
  });

  it("keeps app-icon uploads in locked square-crop mode", async () => {
    render(<BrandingSettingsForm />);

    fireEvent.change(screen.getByLabelText("App icon image file"), {
      target: { files: [new File(["icon"], "icon.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(cropState.props?.file).toBeInstanceOf(File));
    expect(cropState.props?.mode).toBe("square");
    expect(cropState.props?.allowModeChange).toBe(false);
  });

  it("has no profile half: the operator's name, line and picture are on their contact card", async () => {
    const update = vi.fn(() => Promise.resolve());
    state.update = update;
    render(<BrandingSettingsForm />);

    expect(screen.queryByLabelText("Avatar image file")).not.toBeInTheDocument();
    expect(screen.queryByText("Your profile")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Head of AI")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Save branding/ }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const patch = (update.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    for (const key of ["userName", "userRole", "userAvatarDataUrl"]) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it("has no Colours section, and Save sends no colour keys (retired on 2026-10-13, B66)", async () => {
    const update = vi.fn(() => Promise.resolve());
    state.update = update;
    render(<BrandingSettingsForm />);

    expect(screen.queryByRole("heading", { name: "Colours" })).not.toBeInTheDocument();
    for (const label of ["Topbar", "Topbar icons", "Accent"]) {
      expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(`${label} hex`)).not.toBeInTheDocument();
    }
    expect(document.querySelector('input[type="color"]')).toBeNull();
    // What the page keeps: the identity fields and both images.
    expect(screen.getByRole("heading", { name: "Identity" })).toBeInTheDocument();
    expect(screen.getByLabelText("Display logo image file")).toBeInTheDocument();
    expect(screen.getByLabelText("App icon image file")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Arc")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("AI agent orchestration platform")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Save branding/ }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const patch = (update.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    for (const key of ["topbarColor", "accentColor", "topbarIconColor"]) {
      expect(patch).not.toHaveProperty(key);
    }
    // The default name is not saved as a name: the runtime stores none, and the site reads as Arc.
    expect(patch).toMatchObject({ siteName: "", siteDescription: "AI agent orchestration platform" });
  });

  it("has no topbar logo control, and Save sends no topbarLogoDataUrl (retired on 2026-10-13, B69)", async () => {
    const update = vi.fn(() => Promise.resolve());
    state.update = update;
    render(<BrandingSettingsForm />);

    // Two images and only two: the display logo and the app icon.
    const fileInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
    expect(fileInputs.map((input) => input.getAttribute("aria-label"))).toEqual([
      "Display logo image file",
      "App icon image file",
    ]);
    expect(screen.queryByText(/topbar/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/topbar/i)).not.toBeInTheDocument();

    // Change both images, so Save has every image key it can send.
    const DISPLAY = "data:image/png;base64,ZGlzcGxheQ==";
    const ICON = "data:image/png;base64,aWNvbg==";
    fireEvent.change(screen.getByLabelText("Display logo image file"), {
      target: { files: [new File(["logo"], "wide-logo.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(cropState.props?.file).toBeInstanceOf(File));
    expect(cropState.props?.title).toBe("Adjust display logo");
    act(() => (cropState.props?.onConfirm as (dataUrl: string) => void)(DISPLAY));

    fireEvent.change(screen.getByLabelText("App icon image file"), {
      target: { files: [new File(["icon"], "icon.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(cropState.props?.title).toBe("Adjust app icon"));
    act(() => (cropState.props?.onConfirm as (dataUrl: string) => void)(ICON));

    fireEvent.click(screen.getByRole("button", { name: /Save branding/ }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const patch = (update.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(patch).toMatchObject({ siteLogoDataUrl: DISPLAY, siteIconDataUrl: ICON });
    expect(patch).not.toHaveProperty("topbarLogoDataUrl");
  });

  it("saves a name the operator typed, and never saves the default as a name", async () => {
    const update = vi.fn(() => Promise.resolve());
    state.update = update;
    render(<BrandingSettingsForm />);
    const field = screen.getByPlaceholderText("Arc");
    const save = () => fireEvent.click(screen.getByRole("button", { name: /Save branding/ }));
    const sentName = (call: number) => (update.mock.calls[call] as unknown as [Record<string, unknown>])[0].siteName;

    // The site's own name goes through as typed.
    fireEvent.change(field, { target: { value: "  Acme Desk  " } });
    save();
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(sentName(0)).toBe("Acme Desk");

    // The default and the older defaults mean "no name": the runtime stores none.
    // (A blank field cannot be saved at all: Save stays disabled until it has a name.)
    for (const [index, typed] of ["Arc", "  Player One  ", "Easy"].entries()) {
      fireEvent.change(field, { target: { value: typed } });
      save();
      await waitFor(() => expect(update).toHaveBeenCalledTimes(index + 2));
      expect(sentName(index + 1), JSON.stringify(typed)).toBe("");
      // An older default folded into Arc shows as Arc in the field, as the site now reads.
      await waitFor(() => expect(field).toHaveValue("Arc"));
    }
  });
});
