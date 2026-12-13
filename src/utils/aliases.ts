/**
 * Deprecated field names kept as aliases (#583). Pure.
 */
import { ScreencastError } from "./errors.js";

/** The value of `name`, or of its deprecated `old` alias; both given is an
 * error. The warning, when the alias was used, says what to use instead. */
export function aliased<T>(args: Record<string, unknown>, name: string, old: string): { value: T | undefined; warning?: string } {
  const now = args[name] as T | undefined;
  const was = args[old] as T | undefined;
  if (now !== undefined && was !== undefined) throw new ScreencastError(`Give ${name}, not both ${name} and ${old} (its old name).`);
  if (was !== undefined) return { value: was, warning: `${old} is deprecated here; use ${name}.` };
  return { value: now };
}
