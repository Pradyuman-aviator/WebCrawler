/**
 * Asks the local model about fields the patterns could not settle although the
 * text speaks about them. An answer counts only when its quote is in the text
 * and its numbers are in the quote. It is always marked for a person to check.
 */
import { z } from "zod";
import { type Field, field, isQuoted, type Origin } from "../evidence.js";
import type { Model } from "../model.js";
import { excerptAt, flat } from "../text.js";
import type { Requirement } from "./requirements.js";
import { skillsIn } from "./skills.js";

const TOPICS: Record<string, { cue: RegExp; ask: string }> = {
  experience_years: {
    cue: /\b(?:experience|years|freshers?)\b/i,
    ask: "years of work experience required",
  },
  graduation_batch: {
    cue: /\b(?:graduat\w+|batch|class of|final[- ]year|pass(?:ed|ing)?[- ]?out)\b/i,
    ask: "graduation year or batch required",
  },
  education: {
    cue: /\b(?:degree|bachelor|master|b\.?tech|diploma|graduates?|qualification)\b/i,
    ask: "degree or field of study required",
  },
  minimum_marks: {
    cue: /\b(?:cgpa|gpa|marks|percent(?:age)?|aggregate|first class)\b|%/i,
    ask: "minimum marks, CGPA or percentage required",
  },
  stipend: { cue: /\bstipend|paid internship|allowance\b/i, ask: "internship stipend" },
  start_date: {
    cue: /\b(?:start(?:ing)? (?:date|in|from)|join(?:ing)? (?:date|by|in|from)|commenc\w+)\b/i,
    ask: "start or joining date",
  },
  duration: {
    cue: /\b(?:duration|months?|weeks?)\b/i,
    ask: "length of the internship or contract",
  },
  deadline: {
    cue: /\b(?:deadline|last date|closing date|apply (?:by|before)|closes on)\b/i,
    ask: "last date to apply",
  },
  work_authorization: {
    cue: /\b(?:visa|sponsor\w*|citizen\w*|authori[sz]ed to work|work permit)\b/i,
    ask: "visa, citizenship or work permit rule",
  },
};

const Answer = z.object({
  value: z.string().max(120).nullable(),
  quote: z.string().max(400).nullable(),
});

/** Fills some unknown fields. Returns the names it filled. */
export async function askUnclear(
  model: Model,
  text: string,
  origin: Omit<Origin, "text" | "method">,
  fields: Record<string, Field>,
): Promise<string[]> {
  const open = Object.entries(TOPICS).filter(
    ([name, topic]) => fields[name] && fields[name].value === null && topic.cue.test(text),
  );
  if (!open.length) return [];
  const answer = await model.ask({
    task: `From this job posting, find:\n${open.map(([name, topic]) => `- ${name}: ${topic.ask}`).join("\n")}\nFor each give "value" (short) and "quote" (the exact words copied from the page). Use null for both when the page does not state it for applicants.`,
    page: passages(
      text,
      open.map(([, topic]) => topic.cue),
    ),
    schema: z.object(Object.fromEntries(open.map(([name]) => [name, Answer]))),
  });
  const filled: string[] = [];
  for (const [name] of open) {
    const found = (answer as Record<string, z.output<typeof Answer>> | null)?.[name];
    const value = found && checked(found.value, found.quote, text);
    if (!value) continue;
    fields[name] = field({ ...origin, method: "model", text }, value, found.quote, "unclear");
    filled.push(name);
  }
  return filled;
}

/** The value, when the page itself says it. */
export function checked(value: string | null, quote: string | null, text: string): string | null {
  if (!value?.trim() || !quote || quote.trim().length < 3 || !isQuoted(quote, text)) return null;
  const said = flat(quote);
  const numbers = value.match(/\d+(?:\.\d+)?/g) ?? [];
  const plain = said.replace(/(?<=\d),(?=\d)/g, "");
  if (
    !numbers.every((number) =>
      new RegExp(`(?<![\\d.])${number.replace(".", "\\.")}(?![\\d])`).test(plain),
    )
  )
    return null;
  // Without a number, most of the value's words must be the page's words.
  const words = flat(value).match(/[\p{L}]{3,}/gu) ?? [];
  if (!numbers.length && !words.length) return null;
  const shared = words.filter((word) => said.includes(word.slice(0, 5))).length;
  return shared >= words.length * 0.6 ? value.trim() : null;
}

/** Skill lists in words the parser does not know, such as "GSAP" or "Tally". */
export async function askRequirements(model: Model, text: string): Promise<Requirement[]> {
  const answer = await model.ask({
    task: `List the skills, tools or licences this job asks applicants for. For each give "skill" (as written on the page), "need" ("required" or "preferred") and "quote" (the exact words copied from the page). At most 12.`,
    page: text,
    schema: z.object({
      skills: z
        .array(
          z.object({
            skill: z.string().max(60),
            need: z.enum(["required", "preferred"]),
            quote: z.string().max(300),
          }),
        )
        .max(12),
    }),
  });
  return (answer?.skills ?? [])
    .filter(
      ({ skill, quote }) =>
        skill.trim().length > 1 &&
        skill.trim().split(/\s+/).length <= 4 &&
        isQuoted(quote, text) &&
        isQuoted(skill, quote),
    )
    .map(({ skill, need, quote }) => ({
      skills: [skillsIn(skill)[0]?.name ?? skill.trim()],
      need,
      evidence: quote,
    }));
}

/** The lines around the cues, so a long posting fits a small model. */
export function passages(text: string, cues: RegExp[], max = 6000): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const keep = new Set<number>([0]);
  lines.forEach((line, i) => {
    if (cues.some((cue) => cue.test(line))) for (const at of [i - 1, i, i + 1]) keep.add(at);
  });
  const out = [...keep]
    .sort((a, b) => a - b)
    .map((i) => {
      const line = lines[i] ?? "";
      const cue = cues.map((pattern) => line.search(pattern)).find((at) => at >= 0) ?? 0;
      return line.length > 600 ? excerptAt(line, cue, 200) : line;
    });
  return out.join("\n").slice(0, max);
}
