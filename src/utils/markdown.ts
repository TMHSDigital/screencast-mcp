/** Markdown helpers for the reports the tools write (bug_report, step_guide). */

/** Markdown inline text: no emphasis, code, link, or HTML characters, and on
 * one line. For text that came from the screen (control names, window
 * titles), which must not turn into links, images or headings. */
export function mdText(s: string): string {
  return s.replace(/\s*\n\s*/g, " ").replace(/([\\`*_[\]<>#|])/g, "\\$1");
}

/** Text for a line inside a fenced code block: one line, and no run of
 * backticks that would close the fence. */
export function fencedLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, " ").replace(/`{3,}/g, (m) => "'".repeat(m.length));
}
