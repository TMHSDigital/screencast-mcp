/** #607: shortened labels never split an emoji. */
import { describe, it, expect } from "vitest";
import { sliceText } from "../utils/text.js";
import { cleanLabel } from "../utils/chapters.js";

describe("sliceText (#607)", () => {
  it("cuts before a surrogate pair rather than through it", () => {
    expect(sliceText("ab😀cd", 3)).toBe("ab");
    expect(sliceText("ab😀cd", 4)).toBe("ab😀");
    expect(sliceText("abc", 10)).toBe("abc");
    expect(sliceText("abc", 0)).toBe("");
  });
  it("cleanLabel leaves no lone surrogate", () => {
    const label = cleanLabel(`${"x".repeat(7)}😀😀😀`, 9);
    expect(label).toBe("xxxxxxx…");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(label)).toBe(false);
  });
});
