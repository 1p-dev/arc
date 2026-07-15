import { render } from "@testing-library/react";
import { BrandMark } from "@/components/BrandMark";

describe("BrandMark", () => {
  it("contains a wide logo without cropping it", () => {
    const { container } = render(<BrandMark name="Acme" logoDataUrl="/wide-logo.png" />);

    const logo = container.querySelector("img");
    expect(logo).not.toBeNull();
    expect(logo).toHaveClass("object-contain");
    expect(logo).not.toHaveClass("object-cover");
  });
});
