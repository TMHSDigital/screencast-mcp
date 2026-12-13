/**
 * Boolean environment settings, read one way everywhere (#588). Pure.
 */

const ON = ["1", "true", "yes", "on"];
const OFF = ["0", "false", "no", "off"];

/** True for 1, true, yes or on (any case, surrounding spaces ignored). */
export function envFlagOn(value: string | undefined): boolean {
  return ON.includes(value?.trim().toLowerCase() ?? "");
}

/** True when the value is set to something that is neither on nor off. */
export function envFlagInvalid(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase() ?? "";
  return v !== "" && !ON.includes(v) && !OFF.includes(v);
}
