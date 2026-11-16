import { describe, expect, it } from "vitest";
import { MACHINE_SEAT_RESOURCE_PREFIX, machineNameOfSeat, machineSeatResource } from "./machine-seat.js";

describe("the machine seat resource", () => {
  it("is machine:<name>, and reads back to the name", () => {
    expect(MACHINE_SEAT_RESOURCE_PREFIX).toBe("machine:");
    expect(machineSeatResource("box")).toBe("machine:box");
    expect(machineNameOfSeat(machineSeatResource("box"))).toBe("box");
  });

  it("is not any other resource, a near spelling, or a prefix with no machine", () => {
    for (const resource of ["test-runner", "Machine:box", "machines:box", " machine:box", "machine:", "machine:  "]) {
      expect(machineNameOfSeat(resource), resource).toBeUndefined();
    }
  });
});
