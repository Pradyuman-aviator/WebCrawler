/** A value never travels without its proof. Unknown stays unknown. */
import { iso } from "./db.js";
import { flat } from "./text.js";

export type Method = "api" | "json_ld" | "embedded" | "rule" | "pattern" | "model" | "none";
/**
 * verified: given as data by the employer's own feed or structured markup
 * stated: written in the text
 * conditional: written, but not promised
 * unclear: found, but a person should check it
 * unknown: not found
 */
export type Confidence = "verified" | "stated" | "conditional" | "unclear" | "unknown";
export type Field = {
  value: string | number | boolean | string[] | null;
  evidence: string | null;
  source_url: string;
  at: string;
  method: Method;
  confidence: Confidence;
};

/** Where a set of fields was read, and the text every quote must appear in. */
export type Origin = { url: string; at: number; method: Method; text: string };

export const unknown = (origin: Pick<Origin, "url" | "at">): Field => ({
  value: null,
  evidence: null,
  source_url: origin.url,
  at: iso(origin.at),
  method: "none",
  confidence: "unknown",
});

export const isQuoted = (quote: string, text: string) => {
  const wanted = flat(quote);
  return wanted.length > 0 && flat(text).includes(wanted);
};

/** The one place fields are made: a quote that is not in the source is dropped. */
export function field(
  origin: Origin,
  value: Field["value"],
  evidence: string | null | undefined,
  confidence: Exclude<Confidence, "unknown">,
): Field {
  const empty = value === null || value === "" || (Array.isArray(value) && value.length === 0);
  if (empty || !evidence || !isQuoted(evidence, origin.text)) return unknown(origin);
  return {
    value,
    evidence,
    source_url: origin.url,
    at: iso(origin.at),
    method: origin.method,
    confidence,
  };
}
