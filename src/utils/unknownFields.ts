/**
 * Fields a saved file holds that its schema does not know (#556). Zod drops
 * unknown keys silently, so a spec or recipe written by a newer server (or
 * with a typo) would render differently without a word. Comparing what was
 * read with what the schema kept finds them, through unions and nesting. Pure.
 */

/** Paths (`steps.2.layers.0.avoid`) of keys in `input` that `parsed` lacks. */
export function droppedFields(input: unknown, parsed: unknown, path: string[] = []): string[] {
  if (Array.isArray(input) && Array.isArray(parsed)) {
    return input.flatMap((v, i) => droppedFields(v, parsed[i], [...path, String(i)]));
  }
  if (!isPlainObject(input) || !isPlainObject(parsed)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (!(k in parsed)) out.push([...path, k].join("."));
    else out.push(...droppedFields(v, parsed[k], [...path, k]));
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The error text for unknown fields in a saved file. */
export function unknownFieldsMessage(file: string, fields: string[]): string {
  const shown = fields.slice(0, 5).join(", ") + (fields.length > 5 ? `, and ${fields.length - 5} more` : "");
  return `${file} has field(s) this screencast-mcp does not know: ${shown}. It may be from a newer version (update screencast-mcp), or a field is misspelled.`;
}
