import { describe, expect, it } from "vitest";
import { peekMask } from "../web/src/convo";
import { followTop } from "../web/src/screens/Play";

describe("peekMask", () => {
  it("leaves content alone while it is below the header's rounded top", () => {
    expect(peekMask(8, 18, 40)).toBeNull();
    expect(peekMask(8, 18, 26)).toBeNull();
  });

  it("hides whatever has scrolled above the header's rounded top", () => {
    expect(peekMask(8, 18, -100)).toBe("linear-gradient(to bottom, transparent 126px, #000 134px)");
  });
});

describe("followTop", () => {
  it("scrolls to the end when the last turn still clears the header", () => {
    // end card bottom at 1000 in a 600px viewport; last turn at 700, header ends at 200
    expect(followTop(0, 600, 1000, 700, 200)).toBe(400);
  });

  it("stops early so the last turn doesn't slide under the header", () => {
    expect(followTop(0, 600, 1400, 500, 200)).toBe(288);
  });

  it("scrolls to the end when there are no turns", () => {
    expect(followTop(100, 600, 900, undefined, 200)).toBe(400);
  });
});
