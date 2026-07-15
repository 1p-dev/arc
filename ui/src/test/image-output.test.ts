import { fitImageWithin } from "@/lib/image-output";

describe("fitImageWithin", () => {
  it("bounds a wide image without changing its aspect ratio", () => {
    expect(fitImageWithin(1527, 365, 512, 512)).toEqual({ width: 512, height: 122 });
  });

  it("bounds a portrait image without changing its aspect ratio", () => {
    expect(fitImageWithin(365, 1527, 512, 512)).toEqual({ width: 122, height: 512 });
  });

  it("does not enlarge a small source unless requested", () => {
    expect(fitImageWithin(240, 80, 512, 512)).toEqual({ width: 240, height: 80 });
    expect(fitImageWithin(240, 80, 512, 512, true)).toEqual({ width: 512, height: 171 });
  });
});
