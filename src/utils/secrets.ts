/**
 * Secret and error patterns, and masking (#406): shared by bug_report,
 * step_guide, the recording index, the pipeline's secret redaction, and the
 * CLI, so changing the pattern here changes all of them. Pure.
 */
import { regexRanges, trustPattern } from "./ocr.js";

/** Token shapes and labelled values that should never reach a shared report:
 * provider API keys (OpenAI, GitHub, Slack, AWS, Google, Stripe), JWTs, and a
 * `password:`, `token=`, `api key` label with the value after it (also quoted,
 * as in JSON, and after a longer key such as `aws_secret_access_key`), an
 * `Authorization` header's value, a private key header, and `user:password@`
 * in a URL. Matched
 * case-insensitively and with `_`/`-` swapped (OCR misreads, #236). */
export const DEFAULT_SECRET_PATTERN = trustPattern(
  [
    "\\b(?:sk|pk|rk)-[a-z0-9_-]{8,}",
    "\\bgh[pousr]_[a-z0-9]{10,}",
    "\\bgithub_pat_[a-z0-9_]{10,}",
    "\\bxox[abprs]-[a-z0-9-]{8,}",
    "\\bAKIA[0-9A-Z]{12,}",
    "\\bAIza[0-9a-z_-]{20,}",
    "\\beyJ[a-z0-9_-]{8,}\\.[a-z0-9_-]{8,}",
    "-----BEGIN[A-Z ]*PRIVATE KEY-----",
    // user:password@ in a URL.
    "://[^\\s/:@]+:[^\\s/@]+@",
    // An Authorization header with its scheme: the value is the word after
    // "Bearer"/"Basic", not the scheme itself (#450).
    "authorization\\s*[:=]?\\s*(?:(?:bearer|basic|digest|token)\\s+)?\\S+",
    // A labelled value. The label may go on (aws_secret_access_key,
    // token_value), and label and value may be quoted ("password": "x").
    "(?:api.?key|secret|token|passw(?:or)?d|bearer)[\\w-]*[\"']?\\s*[:=]?\\s*[\"']?\\S+",
  ].join("|"),
);

/** Lines worth quoting as the failure: errors, exceptions, and the usual
 * dialog wording for something that went wrong. */
export const DEFAULT_ERROR_PATTERN = trustPattern(
  "error|exception|fail(?:ed|ure)?|fatal|crash|denied|refused|not found|cannot|can't|unable|invalid|" +
    "timed? ?out|traceback|panic|unhandled|warning",
);

export const MASK = "[REDACTED]";

/** Replace whatever `pattern` (a regex) matches in each text with
 * [REDACTED], so OCR'd text quoted in the report cannot leak a secret. Pure. */
export function maskSecrets(texts: string[], pattern: string): string[] {
  if (texts.length === 0) return [];
  const ranges = regexRanges(texts, pattern);
  return texts.map((text, i) => {
    const spans = [...(ranges[i] ?? [])].sort((a, b) => a[0] - b[0]);
    let out = "";
    let at = 0;
    for (const [s, e] of spans) {
      if (e <= at) continue;
      out += text.slice(at, Math.max(at, s)) + (s >= at ? MASK : "");
      at = e;
    }
    return out + text.slice(at);
  });
}
