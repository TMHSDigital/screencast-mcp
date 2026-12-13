import { afterEach, describe, it, expect } from "vitest";
import { defined } from "./testUtils.js";
import {
  parseOcrPass,
  mergePasses,
  normalizeForMatch,
  findMatches,
  regexRanges,
  MAX_QUERY_LENGTH,
  redactionRects,
  passScales,
  ocrLanguage,
  type OcrLine,
} from "../utils/ocr.js";

const word = (text: string, x: number, y = 0, width = text.length * 10, height = 12) => ({ text, x, y, width, height });
function line(words: ReturnType<typeof word>[]): OcrLine {
  const x0 = Math.min(...words.map((w) => w.x));
  const x1 = Math.max(...words.map((w) => w.x + w.width));
  return { text: words.map((w) => w.text).join(" "), words, x: x0, y: defined(words[0]).y, width: x1 - x0, height: 12 };
}

describe("OCR helpers (#117)", () => {
  it("parses a pass and divides out the upscale", () => {
    const lines = parseOcrPass({ lines: [{ text: "Deploy now", words: [{ text: "Deploy", x: 20, y: 40, width: 120, height: 24 }, { text: "now", x: 150, y: 40, width: 60, height: 24 }] }] }, 2);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.words[0]).toEqual({ text: "Deploy", x: 10, y: 20, width: 60, height: 12 });
    expect(lines[0]).toMatchObject({ text: "Deploy now", x: 10, y: 20, width: 95, height: 12 });
  });

  it("accepts PowerShell's single-object (non-array) words and empty passes", () => {
    const lines = parseOcrPass({ lines: [{ text: "OK", words: { text: "OK", x: 0, y: 0, width: 10, height: 10 } }] }, 1);
    expect(lines[0]?.words).toHaveLength(1);
    expect(parseOcrPass({}, 1)).toEqual([]);
  });

  it("explains a missing OCR language, and surfaces other failures", () => {
    expect(() => parseOcrPass({ error: "No OCR recognizer language is installed." }, 1)).toThrow(/Windows OCR is unavailable/);
    expect(() => parseOcrPass({ error: "boom" }, 1)).toThrow(/OCR failed: boom/);
  });

  it("merges passes: adds lines only the later pass found, keeps the longer reading of a shared line", () => {
    const shared2x = line([word("Settings", 10, 0)]);
    const shared4x = line([word("Settings", 10, 0), word(">", 100, 0)]);
    const only4x = line([word("OPENAI-APl-KEY=sk", 10, 30)]);
    const merged = mergePasses([[shared2x], [shared4x, only4x]]);
    expect(merged.map((l) => l.text)).toEqual(["Settings >", "OPENAI-APl-KEY=sk"]);
  });

  it("folds Turkish dotted I and accents, and matches across them (#607)", () => {
    expect(normalizeForMatch("İPTAL")).toBe(normalizeForMatch("iptal"));
    expect(normalizeForMatch("Café")).toBe(normalizeForMatch("cafe"));
    expect(findMatches([line([word("İptal", 0), word("Tamam", 60)])], "iptal").map((m) => m.text)).toEqual(["İptal"]);
  });

  it("normalizes the engine's usual confusions", () => {
    expect(normalizeForMatch("OPENAI_API_KEY")).toBe(normalizeForMatch("OPENAI-APl-KEY"));
    expect(normalizeForMatch("t0ken")).toBe(normalizeForMatch("TOKEN"));
  });

  it("finds a plain query through misreads, boxed around the words it spans", () => {
    const lines = [line([word("export", 0), word("OPENAI-APl-KEY=sk-proj-1", 70)])];
    const m = findMatches(lines, "openai_api_key");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ text: "OPENAI-APl-KEY=sk-proj-1", x: 70 });
  });

  it("finds a phrase across words and every occurrence in a line", () => {
    const lines = [line([word("Save", 0), word("and", 50), word("close", 90), word("Save", 150)])];
    expect(findMatches(lines, "and close").map((m) => [m.text, m.x])).toEqual([["and close", 50]]);
    expect(findMatches(lines, "save").map((m) => m.x)).toEqual([0, 150]);
  });

  it("matches Chinese and Japanese text the engine split into single characters (#567)", () => {
    const lines = [line([word("ファイル", 0), word("を", 60), word("保", 80), word("存", 100), word("OK", 140)])];
    expect(findMatches(lines, "保存").map((m) => [m.text, m.x])).toEqual([["保存", 80]]);
    expect(findMatches(lines, "ファイルを保存").map((m) => m.x)).toEqual([0]);
    expect(findMatches(lines, "保存した", false)).toEqual([]);
    expect(findMatches(lines, "保存 ok").map((m) => m.x)).toEqual([80]);
    expect(findMatches(lines, "を保存", true).map((m) => m.x)).toEqual([60]);
  });

  it("supports regex queries and rejects invalid ones", () => {
    const lines = [line([word("ghp_abc", 0), word("and", 80), word("sk-xyz", 120)])];
    expect(findMatches(lines, "sk-|ghp_", true).map((m) => m.text)).toEqual(["ghp_abc", "sk-xyz"]);
    expect(() => findMatches(lines, "(", true)).toThrow(/Invalid regex/);
  });

  it("matches the documented secret pattern through _ / - misreads (#236)", () => {
    const lines = [line([word("token:", 0), word("ghp-AbC123xyz", 60), word("sk_live", 200)])];
    const hits = findMatches(lines, "sk-|ghp_|api.?key", true);
    expect(hits.map((m) => m.text)).toEqual(["ghp-AbC123xyz", "sk_live"]);
    // A match found in several variants is reported once.
    expect(findMatches([line([word("sk-abc", 0)])], "sk-", true)).toHaveLength(1);
  });

  it("stops a catastrophic regex within its time budget and caps the query length (#185)", () => {
    const started = Date.now();
    expect(() => regexRanges(["a".repeat(40) + "!"], "(a+)+$", 200)).toThrow(/took longer than 0\.2 s/);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(() => findMatches([line([word("x", 0)])], "x".repeat(MAX_QUERY_LENGTH + 1))).toThrow(/at most 500/);
    expect(regexRanges(["ghp-1 x", "none"], "ghp_")).toEqual([[[0, 4]], []]);
  });

  it("masks a large log with the built-in pattern regardless of the budget (#347)", async () => {
    const { DEFAULT_SECRET_PATTERN, maskSecrets } = await import("../utils/secrets.js");
    const lines = Array.from({ length: 2000 }, (_, i) => `${"x".repeat(900)} token=abc${i} ghp_${"a".repeat(20)}`);
    // A 1 ms budget would stop a vm run over this much text; the trusted
    // built-in pattern does not use it.
    const ranges = regexRanges(lines, DEFAULT_SECRET_PATTERN, 1);
    expect(ranges).toHaveLength(2000);
    expect(maskSecrets(lines.slice(0, 1), DEFAULT_SECRET_PATTERN)[0]).not.toMatch(/abc0|ghp_a/);
    // Wrapped, the same pattern is not the trusted string, so it takes the
    // budgeted vm path: both paths run the same scan and agree.
    const sample = lines.slice(0, 3);
    expect(regexRanges(sample, `(?:${DEFAULT_SECRET_PATTERN})`)).toEqual(regexRanges(sample, DEFAULT_SECRET_PATTERN));
  });

  it("masks labelled passwords and finds error lines in other languages (#566)", async () => {
    const { DEFAULT_SECRET_PATTERN, DEFAULT_ERROR_PATTERN, maskSecrets } = await import("../utils/secrets.js");
    const labelled = ["Passwort: hunter2", "Kennwort = hunter2", "mot de passe : hunter2", "Contraseña: hunter2", "Пароль: hunter2", "パスワード：hunter2", "密码: hunter2", "비밀번호: hunter2"];
    for (const [i, masked] of maskSecrets(labelled, DEFAULT_SECRET_PATTERN).entries()) expect(masked, labelled[i]).not.toMatch(/hunter2/);
    for (const line of ["Fehler beim Speichern", "Erreur inattendue", "エラーが発生しました", "保存失败", "Ошибка сети"]) {
      expect(new RegExp(DEFAULT_ERROR_PATTERN, "i").test(line), line).toBe(true);
    }
    // The built-in pattern is longer than a caller's query may be, and is still accepted.
    expect(DEFAULT_SECRET_PATTERN.length).toBeGreaterThan(400);
    expect(findMatches([line([word("Passwort:", 0), word("hunter2", 90)])], DEFAULT_SECRET_PATTERN, true)).toHaveLength(1);
  });

  it("pads redaction rectangles and clamps them to the frame", () => {
    expect(redactionRects([{ x: 2, y: 5, width: 50, height: 10 }], { width: 54, height: 100 })).toEqual([
      { x: 0, y: 1, width: 54, height: 18 },
    ]);
  });

  it("caps upscales to the engine's 10,000 px limit", () => {
    expect(passScales(1920, 1080)).toEqual([2, 4]);
    expect(passScales(3840, 1080)).toEqual([2, 2.6]);
    expect(passScales(9000, 500)).toEqual([1.11]);
  });
});

describe("OCR language (#379)", () => {
  const saved = process.env.SCREENCAST_OCR_LANGUAGE;
  afterEach(() => {
    if (saved === undefined) delete process.env.SCREENCAST_OCR_LANGUAGE;
    else process.env.SCREENCAST_OCR_LANGUAGE = saved;
  });

  it("uses the call's language, else SCREENCAST_OCR_LANGUAGE, else the profile", () => {
    delete process.env.SCREENCAST_OCR_LANGUAGE;
    expect(ocrLanguage()).toBeUndefined();
    expect(ocrLanguage("ja")).toBe("ja");
    process.env.SCREENCAST_OCR_LANGUAGE = " de-DE ";
    expect(ocrLanguage()).toBe("de-DE");
    expect(ocrLanguage("zh-Hans-CN")).toBe("zh-Hans-CN");
    process.env.SCREENCAST_OCR_LANGUAGE = "";
    expect(ocrLanguage()).toBeUndefined();
  });

  it("refuses something that is not a language tag", () => {
    expect(() => ocrLanguage("en US")).toThrow(/not a language tag/);
    expect(() => ocrLanguage("'; Remove-Item")).toThrow(/not a language tag/);
    process.env.SCREENCAST_OCR_LANGUAGE = "x";
    expect(() => ocrLanguage()).toThrow(/not a language tag/);
  });

  it("reports an uninstalled language as an OCR-language problem", () => {
    expect(() => parseOcrPass({ error: "OCR language 'xx-YY' is not installed (installed: en-US)." }, 1)).toThrow(/xx-YY.*installed: en-US/);
  });
});
