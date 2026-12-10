import { describe, it, expect } from "vitest";
import { validateTransition, validateColor } from "../utils/validate.js";

describe("validateTransition", () => {
  it("accepts lowercase xfade names", () => {
    expect(validateTransition("fade")).toBe("fade");
    expect(validateTransition("wipeleft")).toBe("wipeleft");
    expect(validateTransition("circleopen")).toBe("circleopen");
  });
  it("rejects separators, spaces, and filtergraph metacharacters", () => {
    expect(() => validateTransition("wipe-left")).toThrow();
    expect(() => validateTransition("fade ")).toThrow();
    expect(() => validateTransition("fade:drawbox=red")).toThrow();
    expect(() => validateTransition("Fade")).toThrow();
    expect(() => validateTransition("")).toThrow();
  });
});

describe("validateColor", () => {
  it("accepts color names, hex, and name@alpha", () => {
    expect(validateColor("black")).toBe("black");
    expect(validateColor("#1a2b3c")).toBe("#1a2b3c");
    expect(validateColor("#1a2b3cff")).toBe("#1a2b3cff");
    expect(validateColor("white@0.5")).toBe("white@0.5");
  });
  it("rejects values with filtergraph metacharacters", () => {
    expect(() => validateColor("red,drawbox")).toThrow();
    expect(() => validateColor("red:t=fill")).toThrow();
    expect(() => validateColor("black[x]")).toThrow();
    expect(() => validateColor("")).toThrow();
  });
  it("accepts hex with 0x, any case, and an alpha as a decimal or a hex byte (#501)", () => {
    for (const ok of ["0xFF0000", "0xff000080", "#FF0000@0.5", "0xFF0000@.5", "red@1", "red@0", "red@0x80", "LightGoldenRodYellow", "random"]) {
      expect(validateColor(ok)).toBe(ok);
    }
  });
  it("refuses what ffmpeg would refuse mid-render, and says why (#501)", () => {
    expect(() => validateColor("blurple")).toThrow(/not a color name ffmpeg knows/);
    expect(() => validateColor("grey")).toThrow(/ffmpeg spells it "gray"/);
    expect(() => validateColor("DarkSlateGrey@0.5")).toThrow(/ffmpeg spells it "darkslategray"/);
    for (const bad of ["#FFF", "#12345", "0x12", "red@1.5", "red@", "red@half", "@0.5", "ff0000", "red2", "red@0.5@0.5"]) {
      expect(() => validateColor(bad), bad).toThrow(/Invalid color/);
    }
  });
  it("can refuse @alpha for a color that is matched, not drawn", () => {
    expect(validateColor("#00ff00", "key color", { alpha: false })).toBe("#00ff00");
    expect(() => validateColor("#00ff00@0.5", "key color", { alpha: false })).toThrow(/takes no @alpha/);
  });
  it("labels the field in the error message", () => {
    expect(() => validateColor("a:b", "fontColor")).toThrow(/fontColor/);
  });
});
