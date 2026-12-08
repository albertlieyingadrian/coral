import { describe, expect, test } from "bun:test";
import { Clock, parse } from "../src/hlc.ts";

describe("hlc", () => {
  test("stamps keep rising and parsing past 9999 writes in one millisecond", () => {
    const clock = new Clock("device-a", () => 1_000);
    let previous = clock.tick();
    for (let i = 0; i < 10_001; i++) {
      const stamp = clock.tick();
      expect(stamp > previous).toBe(true);
      expect(parse(stamp)).not.toBeNull();
      previous = stamp;
    }
  });

  test("a stamp seen with counter 9999 is followed by a later, valid stamp", () => {
    const clock = new Clock("device-a", () => 1_000);
    const seen = "00000000020009999-device-b";
    clock.observe(seen);
    const stamp = clock.tick();
    expect(stamp > seen).toBe(true);
    expect(parse(stamp)).not.toBeNull();
  });
});
