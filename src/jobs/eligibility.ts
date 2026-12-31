/**
 * Compares what a posting demands with what the caller says about a person.
 * "fails" needs the posting's own explicit words. Anything else is unclear or
 * not stated, and skills never decide eligibility. Nothing here is stored.
 */
import { excerptAt, isPast } from "../text.js";
import { find, readBatches, readMarks, readStudy, readYears } from "./facts.js";
import { countriesIn, countryCode, covers, isRemote, matchesPlace } from "./places.js";
import { readLevel } from "./titles.js";

export type Person = {
  graduation_year?: number;
  branch?: string;
  cgpa?: number;
  cgpa_scale?: number;
  percentage?: number;
  experience_years?: number;
  active_backlogs?: number;
  country?: string;
  city?: string;
  can_relocate?: boolean;
  needs_visa?: boolean;
};
export type Check = {
  name: string;
  result: "meets" | "fails" | "unclear" | "not_stated";
  detail: string;
  evidence: string | null;
  /** The input that would settle an unclear check. */
  missing?: keyof Person;
};
export type Verdict = "eligible" | "not_eligible" | "unclear";
type Post = { title: string; location: string; description: string; deadline: string | null };

const SOFT =
  /\b(?:prefer(?:red|ably)?|nice to have|a plus|bonus|ideally|desirable|desired|good to have|not (?:required|mandatory))\b/i;
const check = (
  name: string,
  result: Check["result"],
  detail: string,
  evidence: string | null = null,
  missing?: keyof Person,
): Check => ({ name, result, detail, evidence, ...(missing ? { missing } : {}) });
/** A preference in the same sentence takes the force out of a demand. */
const failsUnless = (evidence: string): Check["result"] =>
  SOFT.test(evidence) ? "unclear" : "fails";

export function checkEligibility(
  post: Post,
  person: Person,
): { verdict: Verdict; checks: Check[] } {
  const checks = [
    deadline(post),
    place(post, person),
    batch(post, person),
    experience(post, person),
    study(post, person),
    marks(post, person),
    backlogs(post, person),
    workRight(post, person),
  ].filter((item) => item !== null);
  const verdict = checks.some((item) => item.result === "fails")
    ? "not_eligible"
    : checks.some((item) => item.result === "unclear")
      ? "unclear"
      : checks.some((item) => item.result === "meets")
        ? "eligible"
        : "unclear";
  return { verdict, checks };
}

function deadline(post: Post): Check | null {
  if (!post.deadline) return null;
  const day = post.deadline.slice(0, 10);
  return isPast(post.deadline)
    ? check("deadline", "fails", `Applications closed on ${day}.`, day)
    : check("deadline", "meets", `Open until ${day}.`, day);
}

function batch(post: Post, person: Person): Check {
  const name = "graduation_batch";
  const asked = readBatches(`${post.title}\n${post.description}`);
  if (!asked) return check(name, "not_stated", "The posting names no batch.");
  const said = `Asks for ${asked.years.join(", ")}${asked.open ? ` or ${asked.open === "after" ? "later" : "earlier"}` : ""}.`;
  const mine = person.graduation_year;
  if (!mine) return check(name, "unclear", said, asked.excerpt, "graduation_year");
  const low = asked.years[0]!;
  const high = asked.years.at(-1)!;
  const fits =
    asked.years.includes(mine) ||
    (asked.open === "after" && mine >= low) ||
    (asked.open === "before" && mine <= high);
  return check(
    name,
    fits ? "meets" : failsUnless(asked.excerpt),
    `${said} Given: ${mine}.`,
    asked.excerpt,
  );
}

function experience(post: Post, person: Person): Check {
  const name = "experience";
  const asked = readYears(post.description);
  if (!asked) {
    const level = readLevel(post.title);
    if (level === "senior")
      return check(
        name,
        "unclear",
        "The title is a senior role, but no years are stated.",
        post.title,
      );
    return check(name, "not_stated", "No years of experience are stated.");
  }
  const said = `Asks for ${asked.min}${asked.max ? `-${asked.max}` : "+"} years.`;
  const mine = person.experience_years;
  if (mine === undefined) return check(name, "unclear", said, asked.excerpt, "experience_years");
  if (mine >= asked.min) return check(name, "meets", `${said} Given: ${mine}.`, asked.excerpt);
  // An internship that asks for years is usually about something else.
  const early = ["intern", "entry"].includes(readLevel(post.title));
  const swap = /\b(?:or equivalent|or (?:a )?(?:master|ph\.?d|degree))/i.test(asked.excerpt);
  return check(
    name,
    early || swap ? "unclear" : failsUnless(asked.excerpt),
    `${said} Given: ${mine}.${early ? " The title is an early-career role." : ""}`,
    asked.excerpt,
  );
}

const FAMILIES: Record<string, RegExp> = {
  computing:
    /computer|software|information (?:technology|science|systems)|\bcse?\b|\bit\b|data science|artificial intelligence/i,
  electronics: /electr|\bece\b|\beee\b|instrumentation/i,
  mechanical: /mechanical|automobile|production|mechatronic/i,
  civil: /civil|structural/i,
  mathematics: /math|statistic/i,
};
function study(post: Post, person: Person): Check {
  const name = "degree";
  const asked = readStudy(post.description);
  if (!asked) return check(name, "not_stated", "The posting names no branch or degree.");
  if (asked.anyBranch)
    return check(name, "meets", "Open to other branches or equal experience.", asked.excerpt);
  const wanted = Object.entries(FAMILIES).filter(([, words]) => words.test(asked.excerpt));
  if (!person.branch)
    return check(name, "unclear", "Names a field of study.", asked.excerpt, "branch");
  // "A computer science or engineering degree" is open to every engineer.
  const anyEngineer = /\bengineering\b/i.test(
    asked.excerpt.replace(
      /\b(?:computer|software|electrical|electronics?|mechanical|civil|data)(?: science)?(?: and \w+)? engineering\b/gi,
      "",
    ),
  );
  const engineer =
    /engineer/i.test(person.branch) ||
    ["electronics", "mechanical", "civil"].some((name) => FAMILIES[name]!.test(person.branch!));
  if (anyEngineer && (!wanted.length || engineer))
    return /engineer/i.test(person.branch) ||
      Object.values(FAMILIES).some((words) => words.test(person.branch!))
      ? check(
          name,
          "meets",
          `Asks for an engineering degree. Given: ${person.branch}.`,
          asked.excerpt,
        )
      : check(
          name,
          "unclear",
          `Asks for an engineering degree. Given: ${person.branch}.`,
          asked.excerpt,
        );
  if (wanted.some(([, words]) => words.test(person.branch!)))
    return check(name, "meets", `Given: ${person.branch}.`, asked.excerpt);
  if (asked.related)
    return check(
      name,
      "unclear",
      `Accepts a "related field". It does not say whether ${person.branch} counts.`,
      asked.excerpt,
    );
  const strict = /\b(?:must|only|mandatory|strictly)\b/i.test(asked.excerpt);
  return check(
    name,
    strict ? failsUnless(asked.excerpt) : "unclear",
    strict
      ? `Limited to the named branches. Given: ${person.branch}.`
      : `Names other branches without refusing ${person.branch}.`,
    asked.excerpt,
  );
}

function marks(post: Post, person: Person): Check | null {
  const name = "marks";
  const asked = readMarks(post.description);
  if (!asked) return null;
  const said = `Asks for ${asked.need}${asked.percent ? "%" : asked.scale ? ` out of ${asked.scale}` : ""}.`;
  const mine = asked.percent ? person.percentage : person.cgpa;
  if (mine === undefined)
    return check(name, "unclear", said, asked.excerpt, asked.percent ? "percentage" : "cgpa");
  // Marks on different scales are never converted.
  if (!asked.percent && asked.scale !== (person.cgpa_scale ?? 10))
    return check(name, "unclear", `${said} The scale differs from the one given.`, asked.excerpt);
  return check(
    name,
    mine >= asked.need ? "meets" : failsUnless(asked.excerpt),
    `${said} Given: ${mine}.`,
    asked.excerpt,
  );
}

function backlogs(post: Post, person: Person): Check | null {
  const hit = find(
    post.description,
    /\b(?:no|without|zero)\s+(?:active |current |standing |pending )?(?:backlogs?|arrears?)\b/i,
  );
  if (!hit) return null;
  const mine = person.active_backlogs;
  return mine === undefined
    ? check("backlogs", "unclear", "Allows no active backlogs.", hit.excerpt, "active_backlogs")
    : check(
        "backlogs",
        mine === 0 ? "meets" : failsUnless(hit.excerpt),
        `Allows none. Given: ${mine}.`,
        hit.excerpt,
      );
}

const LIMITED =
  /\b(?:must (?:be (?:based|located|residing|a resident)|reside|live)|only (?:open to|considering|accept\w*|hir\w+)|(?:open|available) only to|residents? of|(?:candidates?|applicants?) must be (?:based|located|residing) in|not (?:open|available) to (?:candidates|applicants))\b[^.\n]{0,100}/gi;
function place(post: Post, person: Person): Check {
  const name = "location";
  const where = post.location.trim();
  if (!person.country && !person.city)
    return check(
      name,
      where ? "unclear" : "not_stated",
      where ? `Listed for ${where}.` : "No place is stated.",
      where || null,
      "country",
    );
  const country = person.country ?? "";
  const code = countryCode(country);
  if (code)
    for (const match of post.description.matchAll(LIMITED)) {
      const evidence = excerptAt(post.description, match.index, match[0].length);
      // "The salary range is for residents of the United States only" limits no one.
      if (/\b(?:salary|pay|compensation|benefits?|bonus|equity)\b/i.test(evidence)) continue;
      const named = countriesIn(match[0]);
      if (
        named.size &&
        !named.has(code) &&
        !countriesIn(where).has(code) &&
        !/\b(?:anywhere|worldwide)\b/i.test(match[0])
      )
        return check(
          name,
          // Someone ready to move is only stopped by a missing right to work.
          person.can_relocate && !/\b(?:rights?|authori[sz]\w+|citizens?|visa)\b/i.test(evidence)
            ? "unclear"
            : failsUnless(evidence),
          `Limited to another country. Given: ${country}.`,
          evidence,
        );
    }
  if (!where) return check(name, "not_stated", "No place is stated.");
  const fit = code ? covers(where, country) : "unknown";
  const remote =
    isRemote(`${where} ${post.title}`) ||
    /\b(?:(?:fully|100%|open to|or) remote|remote[- ]first (?:role|position|job)|LI-Remote)\b|#\s?remote\b/i.test(
      post.description,
    );
  const inCity = person.city ? matchesPlace(where, person.city) : false;
  if (inCity || (fit === "yes" && (remote || !person.city || person.can_relocate)))
    return check(name, "meets", `Listed for ${where}.`, where);
  // "India" alone names no city to move to.
  const wide = where.split(/[;,/|]| or | and /).some((part) => code && countryCode(part) === code);
  const cities = where.split(/[;|]| or | and /).every((part) => part.includes(","));
  if (fit === "yes")
    return person.can_relocate === false && (cities || !wide)
      ? check(name, "fails", `On site in ${where}, and moving is ruled out.`, where)
      : check(name, "unclear", `Listed for ${where}, not ${person.city}.`, where, "can_relocate");
  if (fit === "no")
    return person.can_relocate === false && !remote
      ? check(name, "fails", `On site in ${where}, and moving is ruled out.`, where)
      : check(
          name,
          "unclear",
          `Listed for ${where}. It does not say whether people from ${country} can apply.`,
          where,
        );
  return check(name, "unclear", `Listed for ${where}. No country is named.`, where);
}

function workRight(post: Post, person: Person): Check | null {
  const name = "work_authorization";
  const citizen = find(
    post.description,
    /\b(?:(?:must be|only|requires?)[^.\n]{0,30}\b(?:us|u\.s\.|united states|american|uk|eu|indian|canadian) (?:citizen\w*|national\w*)|(?:us|u\.s\.) citizenship (?:is )?required|(?:active|requires?|must (?:have|hold|obtain))[^.\n]{0,25}security clearance)\b[^.\n]{0,80}/i,
  );
  if (citizen) {
    const named = countriesIn(
      citizen.text
        .replace(/\bu\.?s\.?\b/gi, "United States")
        .replace(/american/gi, "United States"),
    );
    const code = person.country ? countryCode(person.country) : null;
    if (/\bindian\b/i.test(citizen.text)) named.add("IN");
    if (!code)
      return check(
        name,
        "unclear",
        "Limits who may work in this role.",
        citizen.excerpt,
        "country",
      );
    if (named.has(code))
      return check(name, "meets", "Matches the citizenship asked for.", citizen.excerpt);
    return check(
      name,
      named.size ? failsUnless(citizen.excerpt) : "unclear",
      "Limited to citizens or cleared people.",
      citizen.excerpt,
    );
  }
  const visa = find(
    post.description,
    /\b(?:(?:not|unable to|cannot|don(?:'|’)t|do not|won(?:'|’)t) (?:be able to |able to |currently )?(?:offer |provide )?(?:visa )?sponsor\w*|no (?:visa )?sponsorship)\b[^.\n]{0,80}/i,
  );
  if (!visa) return null;
  if (person.needs_visa === undefined)
    return check(
      name,
      "unclear",
      "The employer does not sponsor visas.",
      visa.excerpt,
      "needs_visa",
    );
  return check(
    name,
    person.needs_visa ? "fails" : "meets",
    "The employer does not sponsor visas.",
    visa.excerpt,
  );
}
