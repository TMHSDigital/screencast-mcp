/** #583: transitionSec, with the old names kept as deprecated aliases. */
import { describe, it, expect } from "vitest";
import { aliased } from "../utils/aliases.js";
import { layerSchema } from "../utils/layers.js";

describe("transitionSec aliases (#583)", () => {
  it("takes the new name, takes the old one with a warning, and refuses both", () => {
    expect(aliased<number>({ transitionSec: 1 }, "transitionSec", "duration")).toEqual({ value: 1 });
    expect(aliased<number>({ duration: 2 }, "transitionSec", "duration")).toEqual({ value: 2, warning: "duration is deprecated here; use transitionSec." });
    expect(() => aliased({ transitionSec: 1, duration: 2 }, "transitionSec", "duration")).toThrow(/not both transitionSec and duration/);
  });
  it("overlay layers accept transitionSec and still parse the old transition", () => {
    expect(layerSchema.parse({ file: "a.png", transitionSec: 0.5 }).transitionSec).toBe(0.5);
    expect(layerSchema.parse({ file: "a.png", transition: 0.5 }).transition).toBe(0.5);
  });
});
