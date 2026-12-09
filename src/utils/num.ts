/** Small number helpers shared across modules (#501). */

/** Round to three decimals: a millisecond, for times in seconds. */
export const r3 = (n: number): number => Math.round(n * 1000) / 1000;
