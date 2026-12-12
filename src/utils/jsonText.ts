/**
 * JSON written by Windows tools often starts with a UTF-8 byte order mark
 * (PowerShell 5.1's `Set-Content -Encoding UTF8`, some editors), which
 * `JSON.parse` refuses (#595). Pure.
 */
export function parseJsonText(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
