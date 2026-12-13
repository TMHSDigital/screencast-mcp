/** #636: shutdown waits for joins a recording started on its own. */
import { describe, it, expect } from "vitest";
import { selfJoinsSettled, trackSelfJoin } from "../utils/recorder.js";

describe("selfJoinsSettled (#636)", () => {
  it("is true at once with no join running", async () => {
    expect(await selfJoinsSettled(1)).toBe(true);
  });

  it("times out while a join runs, and is true once it has finished", async () => {
    let finish!: () => void;
    trackSelfJoin(new Promise<void>((r) => (finish = r)));
    expect(await selfJoinsSettled(5)).toBe(false);
    finish();
    expect(await selfJoinsSettled(1000)).toBe(true);
  });
});
