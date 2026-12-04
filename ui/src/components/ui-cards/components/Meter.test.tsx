/**
 * Meter component tests (T-1204 / D-1204, Slice S5):
 * normal fill, zero value, target tick, over-quota auto-tick, empty-null collapse,
 * ARIA role="meter" contract, tones, and footer label wrapping / nowrap target.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TONES, type Tone } from "../host/canon";
import Meter, { type MeterProps } from "./Meter";
import { host } from "./test-host";

function drawMeter(props: MeterProps & { ariaLabel?: string; ariaDesc?: string; weight?: number }) {
  const { ariaLabel, ariaDesc, weight, ...meterProps } = props;
  return render(
    <Meter
      {...host()}
      {...meterProps}
      weight={weight}
      accessibility={ariaLabel || ariaDesc ? { label: ariaLabel, description: ariaDesc } : undefined}
    />,
  );
}

describe("Meter", () => {
  it("renders a normal meter with role=meter, ARIA bounds, fill width, and no tick when within max without target", () => {
    const { container } = drawMeter({ value: 65, max: 100, tone: "brand", label: "65 / 100" });
    const meter = screen.getByRole("meter", { name: "65 / 100" });
    expect(meter.getAttribute("data-view")).toBe("Meter");
    expect(meter.getAttribute("data-tone")).toBe("brand");
    expect(meter.hasAttribute("data-exceeded")).toBe(false);
    expect(meter.getAttribute("aria-valuenow")).toBe("65");
    expect(meter.getAttribute("aria-valuemin")).toBe("0");
    expect(meter.getAttribute("aria-valuemax")).toBe("100");
    expect(meter.getAttribute("aria-valuetext")).toBe("65% · 65 / 100");

    const fill = container.querySelector<HTMLElement>(".uc-meter-fill");
    expect(fill?.style.width).toBe("65%");
    expect(container.querySelector(".uc-meter-tick")).toBeNull();
    expect(container.querySelector(".uc-meter-track")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders zero value cleanly with 0% fill and keeps target tick when provided", () => {
    const { container } = drawMeter({ value: 0, max: 100, target: 80, label: "0 / 100", targetLabel: "Target 80" });
    const meter = screen.getByRole("meter");
    expect(meter.getAttribute("aria-valuenow")).toBe("0");
    expect(meter.getAttribute("aria-valuetext")).toBe("0% · 0 / 100 (Target 80)");
    expect(container.querySelector<HTMLElement>(".uc-meter-fill")?.style.width).toBe("0%");
    expect(container.querySelector<HTMLElement>(".uc-meter-tick")?.style.left).toBe("80%");
  });

  it("places a benchmark target tick at target / scaleMax and shows both footer labels", () => {
    const { container } = drawMeter({
      value: 8420,
      max: 10000,
      target: 8000,
      tone: "warning",
      label: "£8,420 / £10,000",
      targetLabel: "Plan £8k",
    });
    const meter = screen.getByRole("meter");
    expect(meter.getAttribute("data-tone")).toBe("warning");
    expect(meter.hasAttribute("data-exceeded")).toBe(false);
    expect(container.querySelector<HTMLElement>(".uc-meter-fill")?.style.width).toBe("84.2%");
    expect(container.querySelector<HTMLElement>(".uc-meter-tick")?.style.left).toBe("80%");
    expect(container.querySelector(".uc-meter-label")?.textContent).toBe("£8,420 / £10,000");
    expect(container.querySelector(".uc-meter-target")?.textContent).toBe("Plan £8k");
  });

  it("auto-marks max with a quota tick when value exceeds max (over-quota)", () => {
    const { container } = drawMeter({
      value: 11.8,
      max: 10,
      tone: "danger",
      label: "11.8 / 10 GB",
      targetLabel: "118%",
    });
    const meter = screen.getByRole("meter");
    expect(meter.getAttribute("data-exceeded")).toBe("true");
    expect(meter.getAttribute("aria-valuenow")).toBe("11.8");
    expect(meter.getAttribute("aria-valuemax")).toBe("10");
    // Does not duplicate "118%" when targetLabel is already "118%"
    expect(meter.getAttribute("aria-valuetext")).toBe("11.8 / 10 GB (118%)");
    expect(container.querySelector<HTMLElement>(".uc-meter-fill")?.style.width).toBe("100%");
    // 10 / 11.8 = 84.7457...% -> 84.75%
    expect(container.querySelector<HTMLElement>(".uc-meter-tick")?.style.left).toBe("84.75%");
  });

  it("stretches scale cleanly when target is greater than max", () => {
    const { container } = drawMeter({ value: 80, max: 100, target: 120 });
    expect(container.querySelector<HTMLElement>(".uc-meter-fill")?.style.width).toBe("66.67%");
    expect(container.querySelector<HTMLElement>(".uc-meter-tick")?.style.left).toBe("100%");
  });

  it("returns null when value or max is missing or invalid so empty tile slots collapse cleanly", () => {
    const cases: MeterProps[] = [
      {},
      { value: 10 },
      { max: 10 },
      { value: -1, max: 10 },
      { value: 5, max: 0 },
      { value: 5, max: -10 },
      { value: Number.NaN, max: 10 },
      { value: 5, max: Number.POSITIVE_INFINITY },
    ];
    for (const props of cases) {
      const { container, unmount } = drawMeter(props);
      expect(container.innerHTML, JSON.stringify(props)).toBe("");
      unmount();
    }
  });

  it("handles footer presence and wrapping structure for label-only, targetLabel-only, both, or neither", () => {
    const none = drawMeter({ value: 50, max: 100 });
    expect(none.container.querySelector(".uc-meter-meta")).toBeNull();
    expect(screen.getByRole("meter").getAttribute("aria-valuetext")).toBe("50%");
    none.unmount();

    const targetOnly = drawMeter({ value: 50, max: 100, targetLabel: "Goal 100" });
    expect(targetOnly.container.querySelector(".uc-meter-meta")).not.toBeNull();
    expect(targetOnly.container.querySelector(".uc-meter-label")).toBeNull();
    expect(targetOnly.container.querySelector(".uc-meter-target")?.textContent).toBe("Goal 100");
    expect(screen.getByRole("meter").getAttribute("aria-valuetext")).toBe("50% · Goal 100");
    targetOnly.unmount();

    const longLabel = drawMeter({
      value: 92,
      max: 100,
      label: "Quarterly enterprise retention target across EMEA regions",
      targetLabel: "92%",
    });
    expect(longLabel.container.querySelector(".uc-meter-label")?.textContent).toBe(
      "Quarterly enterprise retention target across EMEA regions",
    );
    expect(longLabel.container.querySelector(".uc-meter-target")?.textContent).toBe("92%");
    longLabel.unmount();
  });

  it("applies accessibility label, description title, flex weight, and all canon tones", () => {
    for (const tone of TONES as readonly Tone[]) {
      const { container, unmount } = drawMeter({ value: 40, max: 100, tone });
      expect(container.querySelector(".uc-meter")?.getAttribute("data-tone")).toBe(tone);
      unmount();
    }
    const { container } = drawMeter({
      value: 75,
      max: 100,
      ariaLabel: "API quota",
      ariaDesc: "Monthly request ceiling",
      weight: 2,
    });
    const meter = screen.getByRole("meter", { name: "API quota" });
    expect(meter.getAttribute("title")).toBe("Monthly request ceiling");
    expect((container.querySelector(".uc-meter") as HTMLElement).style.flex).toBe("2 1 0%");
  });
});
