/** What a job title says about level, and how well it answers a search. */
const EARLY =
  /\b(intern(?:ship)?|graduate|new grad|freshers?|entry[- ]level|early career|campus|trainee|apprentice|junior|jr\.?|sde[- ]?(?:1|i)\b|engineer[- ]?(?:1|i)\b|associate (?:software|developer|engineer))\b/i;
const SENIOR =
  /\b(senior|sr\.?|staff|principal|lead|manager|director|head|vp|architect|distinguished|fellow|chief|(?:sde|sdet|engineer|developer|swe|scientist)[- ]{0,3}[2-4]|(?<!\bI\/)(?:ii|iii|iv)|sme)\b/i;
export type Level = "intern" | "entry" | "senior" | "open";

export function readLevel(title: string): Level {
  if (/\bintern(?:ship)?s?\b/i.test(title)) return "intern";
  // "Senior Associate" is senior; "Associate Software Engineer" is not.
  if (SENIOR.test(title)) return "senior";
  return EARLY.test(title) ? "entry" : "open";
}

export const normalizeTitle = (value: string) =>
  value
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();

const SYNONYMS: string[][] = [
  ["sde", "swe", "software engineer", "software developer", "software development engineer"],
  ["ml", "machine learning"],
  ["ai", "artificial intelligence"],
  ["frontend", "front end", "front-end"],
  ["backend", "back end", "back-end"],
  ["fullstack", "full stack", "full-stack"],
  ["intern", "internship"],
  ["devops", "site reliability", "sre"],
  ["qa", "quality assurance", "test engineer", "sdet"],
];
const STOP = new Set([
  "and",
  "or",
  "the",
  "a",
  "an",
  "in",
  "for",
  "of",
  "job",
  "jobs",
  "role",
  "roles",
  "opening",
  "openings",
]);

/** 0 means no match. Title words count for more than the description. */
export function matchScore(query: string, title: string, description: string | null): number {
  const whole = ` ${normalizeTitle(query)} `;
  if (!whole.trim()) return 1;
  const heading = ` ${normalizeTitle(title)} `;
  if (heading.includes(whole)) return 1;
  const body = ` ${normalizeTitle(description ?? "")} `;
  // Each known phrase or word of the query is one need with its alternatives.
  const needs: string[][] = [];
  let rest = whole;
  for (const group of SYNONYMS)
    for (const name of [...group].sort((a, b) => b.length - a.length))
      if (rest.includes(` ${normalizeTitle(name)} `)) {
        rest = rest.replace(` ${normalizeTitle(name)} `, "  ");
        needs.push(group.map(normalizeTitle));
        break;
      }
  for (const word of rest.split(" ")) if (word && !STOP.has(word)) needs.push([word]);
  if (!needs.length) return 1;
  const within = (text: string, names: string[]) =>
    names.some((name) => text.includes(` ${name} `) || text.includes(` ${name}s `));
  const inTitle = needs.filter((names) => within(heading, names)).length;
  const inBody = needs.filter((names) => !within(heading, names) && within(body, names)).length;
  if (inTitle + inBody < needs.length || inTitle === 0) return 0;
  return (inTitle + inBody * 0.4) / needs.length;
}
