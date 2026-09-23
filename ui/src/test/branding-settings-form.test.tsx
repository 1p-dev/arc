import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
      siteName: "Easy",
      siteDescription: "AI agent orchestration platform",
      hasSiteLogo: true,
      hasSiteIcon: false,
      hasTopbarLogo: false,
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
});
