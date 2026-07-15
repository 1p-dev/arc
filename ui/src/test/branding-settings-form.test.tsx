import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cropState = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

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
      userName: "User",
      userRole: "Head of AI",
      hasSiteLogo: false,
      hasTopbarLogo: false,
      hasUserAvatar: false,
    },
    update: vi.fn(),
    siteLogoUrl: undefined,
    userAvatarUrl: undefined,
  }),
}));

import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";

beforeEach(() => {
  cropState.props = null;
});

describe("BrandingSettingsForm image handling", () => {
  it("opens site logos in raw mode with square crop available", async () => {
    const { container } = render(<BrandingSettingsForm />);
    const fileInputs = container.querySelectorAll<HTMLInputElement>('input[type="file"]');

    fireEvent.change(fileInputs[0], {
      target: { files: [new File(["logo"], "wide-logo.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(cropState.props?.file).toBeInstanceOf(File));
    expect(cropState.props?.mode).toBe("raw");
    expect(cropState.props?.allowModeChange).toBe(true);
  });

  it("keeps the user avatar in locked square-crop mode", async () => {
    const { container } = render(<BrandingSettingsForm />);
    const fileInputs = container.querySelectorAll<HTMLInputElement>('input[type="file"]');

    fireEvent.change(fileInputs[1], {
      target: { files: [new File(["avatar"], "avatar.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(cropState.props?.file).toBeInstanceOf(File));
    expect(cropState.props?.mode).toBe("square");
    expect(cropState.props?.allowModeChange).toBe(false);
  });
});
