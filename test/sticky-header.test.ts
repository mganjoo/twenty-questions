import { describe, expect, it } from "vitest";
import { convoFollowTop, isNearBottom } from "../web/src/lib/watch";
import { viewportHeightMode } from "../web/src/ui";

describe("isNearBottom", () => {
  it("is true when content fits or scrollTop is within the bottom threshold", () => {
    expect(isNearBottom({ scrollTop: 0, clientHeight: 400, scrollHeight: 350 })).toBe(true);
    expect(isNearBottom({ scrollTop: 360, clientHeight: 400, scrollHeight: 800 })).toBe(true);
    expect(isNearBottom({ scrollTop: 352, clientHeight: 400, scrollHeight: 800 })).toBe(true);
  });

  it("is false when scrolled up inspecting older turns", () => {
    expect(isNearBottom({ scrollTop: 120, clientHeight: 400, scrollHeight: 800 })).toBe(false);
    expect(isNearBottom({ scrollTop: 351, clientHeight: 400, scrollHeight: 800 })).toBe(false);
  });
});

describe("convoFollowTop", () => {
  it("scrolls to the bottom when the last turn still fits cleanly", () => {
    // 1000px content inside 400px convo; last turn starts at 680 -> maxTop=600 < 672
    expect(convoFollowTop({ scrollHeight: 1000, clientHeight: 400, lastTurnTop: 680 })).toBe(600);
  });

  it("stops early so the newest turn does not scroll off the top when a tall end card lands", () => {
    // 1200px content inside 400px convo; last turn starts at 500 -> clamp to 492 instead of 800
    expect(convoFollowTop({ scrollHeight: 1200, clientHeight: 400, lastTurnTop: 500 })).toBe(492);
  });

  it("scrolls to the bottom when there are no turns", () => {
    expect(convoFollowTop({ scrollHeight: 700, clientHeight: 400 })).toBe(300);
    expect(convoFollowTop({ scrollHeight: 200, clientHeight: 400 })).toBe(0);
  });
});

describe("viewportHeightMode", () => {
  it("classifies normal, short, and tiny keyboard-open viewport heights", () => {
    expect(viewportHeightMode(720)).toBe("normal");
    expect(viewportHeightMode(580)).toBe("normal");
    expect(viewportHeightMode(440)).toBe("short");
    expect(viewportHeightMode(380)).toBe("short");
    expect(viewportHeightMode(300)).toBe("tiny");
    expect(viewportHeightMode(272)).toBe("tiny");
    expect(viewportHeightMode(230)).toBe("tiny");
  });
});
