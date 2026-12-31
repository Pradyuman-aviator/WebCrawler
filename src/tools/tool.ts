/** The shape every tool shares, and the limits that keep results small. */
import { z } from "zod";
import type { App } from "../app.js";

export type Tool = {
  name: string;
  /** Part of the small set offered with WEBCRAWLER_TOOLS=core. */
  core?: boolean;
  /** One or two plain sentences: what it does and when to use it. */
  description: string;
  input: z.ZodObject;
  output: z.ZodObject;
  /** True when the tool only reads the web and its own database. */
  readOnly?: boolean;
  run(app: App, input: never): Promise<Record<string, unknown>>;
};

export const tool = <I extends z.ZodObject, O extends z.ZodObject>(definition: {
  name: string;
  core?: boolean;
  description: string;
  input: I;
  output: O;
  readOnly?: boolean;
  run(app: App, input: z.output<I>): Promise<z.input<O>>;
}): Tool => definition as unknown as Tool;

/** Every result starts with these, so a caller can always tell what to do. */
export const envelope = {
  status: z
    .enum(["ok", "empty", "partial", "suspicious", "failed", "needs_user", "unknown"])
    .describe("Only 'empty' means the source says there is nothing."),
  message: z.string().optional(),
  next: z.string().optional().describe("What to do next."),
};
export type Status = z.infer<typeof envelope.status>;
/** Keeps a status a known word instead of any string. */
export const is = (status: Status): Status => status;
export const offset = z.int().min(0).default(0).describe("Start here to read more.");
export const nextOffset = z
  .int()
  .optional()
  .describe("Present when there is more. Call again with this offset.");

/** Takes rows until the result would be too long for the caller. */
export function fitRows<T>(
  rows: T[],
  from: number,
  limit: number,
  budget: number,
): { rows: T[]; next_offset?: number } {
  const out: T[] = [];
  let used = 0;
  for (const row of rows.slice(from, from + limit)) {
    used += JSON.stringify(row).length + 1;
    if (out.length && used > budget) break;
    out.push(row);
  }
  const next = from + out.length;
  return next < rows.length ? { rows: out, next_offset: next } : { rows: out };
}

/** A part of a long text, cut at a line or word end. */
export function fitText(
  text: string,
  from: number,
  max: number,
): { text: string; next_offset?: number } {
  if (text.length - from <= max) return { text: text.slice(from) };
  const part = text.slice(from, from + max);
  const line = part.lastIndexOf("\n");
  const word = part.lastIndexOf(" ");
  const cut = line > max * 0.6 ? line + 1 : word > max * 0.6 ? word + 1 : max;
  return { text: part.slice(0, cut), next_offset: from + cut };
}
