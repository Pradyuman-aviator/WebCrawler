/**
 * Which skills a posting requires, which are alternatives and which are only
 * preferred: "Java or Python and Docker; Kubernetes preferred".
 */
import { excerptAt } from "../text.js";
import { type SkillAt, skillsIn } from "./skills.js";

export type Requirement = {
  /** More than one name means any one of them is enough. */
  skills: string[];
  need: "required" | "preferred";
  evidence: string;
};

const SOFT =
  /\b(?:prefer(?:red|ably|ence)?|nice[- ]to[- ]haves?|good[- ]to[- ]haves?|(?:is |are |be )?an? (?:big |huge |strong |added |definite )?(?:plus|bonus|advantage)|bonus(?: points)?|desir(?:ed|able)|ideally|optional(?:ly)?|would be (?:great|nice|helpful)|not (?:required|mandatory|necessary)|brownie points)\b/i;
const HARD_HEAD =
  /\b(?:requirements?|qualifications?|must[- ]haves?|what (?:you(?:'|’)ll (?:need|bring|have)|you need|you bring|we(?:'|’)re looking for|we are looking for|we look for|we expect)|who you are|you have|you (?:should|must) have|skills?|about you|your (?:profile|background|experience)|eligibility|experience|looking for)\b/i;
const OTHER_HEAD =
  /\b(?:responsibilit\w+|what you(?:'|’)ll (?:do|be doing|build|work)|what you will|you will|the role|about (?:us|the|\w+$)|who we are|why (?:join|us|work)|benefits|perks|what we offer|we offer|compensation|our (?:stack|tech stack|values|culture)|duties|day[- ]to[- ]day|equal opportunit\w+|hiring process|how to apply)\b/i;
const ASKS =
  /\b(?:experience|experienced|proficien\w+|knowledge|familiar\w*|understanding|expertise|hands[- ]on|strong|solid|must|required?|requires|skilled|fluen\w+|command|working with|ability|comfort\w*|background|degree of|competen\w+|well[- ]versed|exposure|you know|you have|skills?)\b/i;
const EXAMPLES =
  /\b(?:one or more|one of|any of|at least one|either|such as|like|e\.g\.?|for example|including but not limited to|similar to|or similar|or equivalent)\b/i;

type Section = "hard" | "soft" | "other" | "none";
function readHeading(line: string): Section | null {
  const text = line.replace(/^[\s#*\-•]+|[\s:*]+$/g, "");
  if (!text || text.length > 70 || /[.;,]$/.test(text) || skillsIn(text).length > 1) return null;
  if (SOFT.test(text)) return "soft";
  if (OTHER_HEAD.test(text)) return "other";
  // Short lines only: "Experience with Go" is an item, not a heading.
  return HARD_HEAD.test(text) &&
    (text.split(/\s+/).length <= 5 || /:\s*$/.test(line)) &&
    !skillsIn(text).length
    ? "hard"
    : null;
}

export function readRequirements(description: string): Requirement[] {
  const found: Requirement[] = [];
  let section: Section = "none";
  let from = 0;
  for (const line of description.split(/(\n)/)) {
    const start = from;
    from += line.length;
    if (!line.trim()) continue;
    const heading = readHeading(line);
    if (heading) {
      section = heading;
      continue;
    }
    for (const part of clauses(line)) {
      const skills = skillsIn(part.text);
      if (!skills.length) continue;
      const soft =
        SOFT.test(part.text) || (section === "soft" && !/\b(?:must|required)\b/i.test(part.text));
      if (!soft && section !== "hard" && !(ASKS.test(part.text) && section !== "other")) continue;
      for (const names of group(part.text, skills))
        found.push({
          skills: names,
          need: soft ? "preferred" : "required",
          evidence: excerptAt(description, start + part.start + skills[0]!.start, 1),
        });
    }
  }
  return merge(found);
}

/** Splits a line where the kind of need can change. */
function clauses(line: string): Array<{ text: string; start: number }> {
  const parts: Array<{ text: string; start: number }> = [];
  const ends =
    /;\s*|(?<=[a-z0-9)+#]{2})\.\s+(?=[A-Z])|\s+[–—]\s+|\s\((?=[^)]*\b(?:prefer|plus|bonus|nice)[^)]*\))/g;
  let start = 0;
  for (const match of [...line.matchAll(ends), null]) {
    const end = match ? match.index : line.length;
    parts.push(...splitSoftTail(line.slice(start, end), start));
    if (match) start = match.index + match[0].length;
  }
  return parts;
}

/** "Strong Python, Kubernetes is a plus": only the last part is optional. */
function splitSoftTail(text: string, start: number) {
  const soft = text.match(SOFT);
  const whole = [{ text, start }];
  if (soft?.index === undefined) return whole;
  const skills = skillsIn(text);
  const before = skills.filter((skill) => skill.end <= soft.index!);
  const last = before.at(-1);
  const prior = before.at(-2);
  if (!last || !prior || !ASKS.test(text.slice(0, prior.start))) return whole;
  const gap = text.slice(prior.end, last.start);
  // A plain list ("Java, Python and Go preferred") is optional as a whole.
  const cut = gap.search(/,\s*(?!and\b|or\b)|,?\s+(?:and|with|while|but)\s+(?=\w+)/i);
  const own =
    /\b(?:is|are|would be|as)\s+(?:an?\s+)?(?:\w+\s+)?$/i.test(text.slice(last.end, soft.index)) ||
    /^(?:is|are|would be|an?)\b/i.test(soft[0]);
  if (cut < 0 || !own || (before.length > 2 && !/[a-z]{4,}/i.test(gap.slice(cut)))) return whole;
  const at = prior.end + cut;
  return [
    { text: text.slice(0, at), start },
    { text: text.slice(at), start: start + at },
  ];
}

/** Turns "Java, Python or Go and Docker" into [Java|Python|Go] and [Docker]. */
function group(text: string, skills: SkillAt[]): string[][] {
  const joins = skills.slice(1).map((skill, i) => {
    const gap = text.slice(skills[i]!.end, skill.start);
    if (gap.length > 40) return "break";
    if (/^\s*\/\s*$/.test(gap) || /\bor\b/i.test(gap)) return "or";
    if (/\band\b|&|\+/i.test(gap)) return "and";
    return /^[\s,()]*$/.test(gap) ? "comma" : "break";
  });
  // A comma means whatever ends its list: "A, B or C" and "A, B and C".
  for (let i = joins.length - 1; i >= 0; i -= 1)
    if (joins[i] === "comma") joins[i] = joins[i + 1] === "or" ? "or" : "and";
  const groups: SkillAt[][] = [[skills[0]!]];
  skills.slice(1).forEach((skill, i) => {
    if (joins[i] === "or") groups.at(-1)!.push(skill);
    else groups.push([skill]);
  });
  const lead = text.slice(0, skills[0]!.start);
  const cue = lead.match(new RegExp(`${EXAMPLES.source}[^,;]{0,40}$`, "i"));
  const list = joins.every((join) => join !== "break");
  if (cue && list && skills.length > 1) return [unique(skills)];
  return groups.map(unique);
}
const unique = (skills: SkillAt[]) => [...new Set(skills.map((skill) => skill.name))];

/** One entry per skill set; a requirement outweighs a preference. */
function merge(all: Requirement[]): Requirement[] {
  const out: Requirement[] = [];
  for (const item of [...all].sort(
    (a, b) => Number(a.need === "preferred") - Number(b.need === "preferred"),
  )) {
    const covered = out.some((known) => known.skills.every((name) => item.skills.includes(name)));
    if (!covered) out.push(item);
  }
  return out;
}

export const summary = (all: Requirement[]) => ({
  required: all
    .filter((r) => r.need === "required" && r.skills.length === 1)
    .map((r) => r.skills[0]!),
  one_of: all.filter((r) => r.need === "required" && r.skills.length > 1).map((r) => r.skills),
  preferred: [...new Set(all.filter((r) => r.need === "preferred").flatMap((r) => r.skills))],
});
