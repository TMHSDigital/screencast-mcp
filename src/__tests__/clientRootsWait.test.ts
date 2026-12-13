/** #599: waiting for the client's roots without a polling loop. */
import { describe, it, expect, afterEach } from "vitest";
import { setClientRoots, whenClientRoots } from "../utils/paths.js";

afterEach(() => setClientRoots(null));

describe("whenClientRoots (#599)", () => {
  it("resolves once roots arrive, and times out when they do not", async () => {
    setClientRoots("pending");
    expect(await whenClientRoots(20)).toBe(false);
    const waiting = whenClientRoots(5_000);
    setClientRoots(["C:/work"]);
    expect(await waiting).toBe(true);
    expect(await whenClientRoots(1)).toBe(true);
  });
});
