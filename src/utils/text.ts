/**
 * Small string helpers shared by the tools that shorten text for labels,
 * titles and snippets. Pure.
 */

/** The first `n` UTF-16 units of `s`, one fewer when the cut would split a
 * surrogate pair, so an emoji or other astral character is never left as a
 * lone half (#607). */
export function sliceText(s: string, n: number): string {
  if (n <= 0) return "";
  if (n >= s.length) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}
