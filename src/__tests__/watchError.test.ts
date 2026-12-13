/** #571: stopWhen/saveWhen record why they cannot check the screen. */
import { describe, it, expect } from "vitest";
import { watchErrorReporter } from "../utils/sessionWatchers.js";
import type { SessionStore } from "../utils/sessions.js";

describe("watchErrorReporter (#571)", () => {
  it("records the error on the session once the check has failed three polls in a row", () => {
    const updates: Array<Record<string, unknown>> = [];
    const store = { tryUpdate: (_id: string, patch: Record<string, unknown>) => updates.push(patch) } as unknown as SessionStore;
    const report = watchErrorReporter(store, "rec-1", "stopWhen");
    report(new Error("no OCR"), 1);
    report(new Error("no OCR"), 2);
    expect(updates).toEqual([]);
    report(new Error("no OCR"), 3);
    report(new Error("no OCR"), 4);
    expect(updates).toEqual([{ watchError: "stopWhen could not check the screen 3 times in a row: no OCR" }]);
  });
});
