/**
 * Facts a posting states in plain words. Fixed patterns read them, and each
 * one keeps the sentence it came from. No match means unknown, never a guess.
 */
import type { Confidence } from "../evidence.js";
import { excerptAt } from "../text.js";

export type Fact = {
  value: string | number | boolean | string[];
  evidence: string;
  confidence: Exclude<Confidence, "unknown" | "verified">;
};
type Found = { text: string; excerpt: string; match: RegExpMatchArray };

export function find(text: string, pattern: RegExp): Found | null {
  const match = text.match(pattern);
  if (!match || match.index === undefined) return null;
  return { text: match[0], excerpt: excerptAt(text, match.index, match[0].length), match };
}
const stated = (value: Fact["value"], evidence: string): Fact => ({
  value,
  evidence,
  confidence: "stated",
});

/** Years next to graduation words. An internship year is not a batch. */
export function readBatches(
  text: string,
): { years: number[]; open: "after" | "before" | null; excerpt: string } | null {
  const patterns = [
    /(?:graduat\w*|class of|batch(?:es)?(?: of)?|pass(?:ing)?[- ]?out(?: in| of)?|complet\w+ (?:your |their |a )?(?:degree|studies))[^.\n]{0,90}?\b20[2-3]\d\b(?:[^.\n]{0,40}\b20[2-3]\d\b)*/i,
    /\b20[2-3]\d\b(?:\s*(?:,|\/|&|and|or|-|–|to)\s*\b20[2-3]\d\b)*\s*(?:graduat\w*|batch|pass[- ]?outs?|grads?)\b/i,
  ];
  for (const pattern of patterns) {
    const hit = find(text, pattern);
    if (!hit) continue;
    // "Summer 2027 internship ... graduating" must not lend its year.
    const cleaned = hit.text.replace(
      /\b(?:summer|winter|spring|fall|autumn|intern(?:ship)?)\s+20[2-3]\d\b|\b20[2-3]\d\s+(?:summer|winter|intern(?:ship)?s?)\b/gi,
      " ",
    );
    let years = [...cleaned.matchAll(/\b(20[2-3]\d)\b/g)].map((m) => Number(m[1]));
    if (years.length === 0) continue;
    if (years.length === 2 && /between|from|to\b|through|–|\d\s*-\s*[a-z]*\s*\d/i.test(cleaned)) {
      const low = Math.min(...years);
      years = Array.from({ length: Math.max(...years) - low + 1 }, (_, i) => low + i);
    }
    const open = /or later|onwards|and after|\bafter\b|no earlier/i.test(hit.excerpt)
      ? "after"
      : /or earlier|\bbefore\b|\bby\b|no later/i.test(hit.excerpt)
        ? "before"
        : null;
    return { years: [...new Set(years)].sort(), excerpt: hit.excerpt, open };
  }
  return null;
}

/** The years of experience asked of the applicant; the strictest line wins. */
const NUMBERS = "zero one two three four five six seven eight nine ten".split(" ");
const WORD_YEARS = new RegExp(
  `\\b(?:${NUMBERS.slice(1).join("|")})\\b(?=\\s*(?:\\+|plus|(?:or|and) (?:more|above)|(?:to|-|–) \\w+)?\\s*(?:years?|yrs?)\\b)`,
  "gi",
);
export function readYears(
  text: string,
): { min: number; max: number | null; excerpt: string } | null {
  const digits = text.replace(WORD_YEARS, (word) =>
    String(NUMBERS.indexOf(word.toLowerCase())).padEnd(word.length),
  );
  const pattern =
    /(?<![\d$₹€£]|\d\.)(\d{1,2}(?:\.\d)?)\s*(months?\b|years?\b(?=\s*(?:-|–|—|to)\s*\d))?\s*(?:\+|plus\b|(?:or|and) (?:more|above)\b)?\s*(?:(?:-|–|—|to)\s*(\d{1,2})\s*\+?\s*)?(?:years?|yrs?)\b(?!\s*(?:old|ago|contract|bond|degree|program))(?=([^.\n]{0,80}))/gi;
  let best: { min: number; max: number | null; excerpt: string } | null = null;
  for (const match of digits.matchAll(pattern)) {
    // Only the same sentence counts. The one before is about something else.
    const lead =
      digits
        .slice(Math.max(0, match.index - 70), match.index)
        .split(/[.;\n]/)
        .at(-1) ?? "";
    const around = lead + match[0] + match[4];
    if (
      !/experience|exp\b|working|hands[- ]on|expertise|proficien\w+|must[- ]have|building|professional|industry|software|engineering|development|years? (?:in|of|with|as)\b|years? \w+ing\b/i.test(
        around,
      )
    )
      continue;
    if (
      /\b(?:we have|we've|founded)\b|\b(?:past|last|next|within|for over)(?: the)?\s*$/i.test(lead)
    )
      continue;
    // "Acme spent eight years building" is about the company.
    if (/\bspent\s*$/i.test(lead) && !/\b(?:you|who|have|has)\b/i.test(lead)) continue;
    // A bonus line does not set the minimum, nor does one for a higher level.
    // "5 years in sales, ideally in software" still asks for the years.
    const clause = lead + match[0] + match[4]!.split(/[,;([]/)[0];
    if (/\b(?:preferred|nice to have|a plus|bonus|ideally)\b/i.test(clause)) continue;
    if (/\bfor (?:the )?(?:\w+ ){0,2}(?:candidates?|levels?|roles?|positions?)\b/i.test(lead))
      continue;
    // "6 months to 3 years" starts below one year.
    const min = /^m/i.test(match[2] ?? "") ? 0 : Number(match[1]);
    if (min > 20) continue;
    if (!best || min > best.min)
      best = {
        min,
        max: match[3] ? Number(match[3]) : null,
        excerpt: excerptAt(text, match.index, match[0].length),
      };
  }
  return best;
}

const CURRENCY: Record<string, string> = {
  "₹": "INR",
  rs: "INR",
  $: "USD",
  "€": "EUR",
  "£": "GBP",
};
export type Pay = {
  currency: string;
  low: number;
  high: number;
  per: "month" | "year" | "hour" | null;
  excerpt: string;
};
const SIGN = String.raw`(₹|\$|€|£|\brs\.?|\binr\b|\busd\b|\beur\b|\bgbp\b)`;
const AMOUNT = String.raw`([\d,]+(?:\.\d+)?)\s*(k\b|lpa\b|l\b|lakhs?\b|lacs?\b|crores?\b|cr\b)?`;
const PAY = new RegExp(
  `${SIGN}\\s*${AMOUNT}(?:\\s*(?:-|–|—|to)\\s*${SIGN}?\\s*${AMOUNT})?([^\\n]{0,40})`,
  "gi",
);
const LPA = /\b(\d+(?:\.\d+)?)\s*(?:(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(?:lpa|lakhs? per annum)\b/gi;

/** Every amount is kept in the period the posting used. Nothing is converted. */
export function readPay(text: string): Pay[] {
  const scale = (raw: string, unit = "") => {
    const value = Number(raw.replace(/,/g, ""));
    if (/^k/i.test(unit)) return value * 1000;
    if (/^cr/i.test(unit)) return value * 10_000_000;
    return /^l/i.test(unit) ? value * 100_000 : value;
  };
  const out: Pay[] = [];
  for (const match of text.matchAll(PAY)) {
    const [, sign = "", a = "", au, , b, bu, after = ""] = match;
    const own =
      text
        .slice(Math.max(0, match.index - 60), match.index)
        .split(/[.\n]/)
        .at(-1) ?? "";
    // An amount alone on its line is explained by the heading above it.
    const lead = own.trim()
      ? own
      : (text
          .slice(Math.max(0, match.index - 80), match.index)
          .trimEnd()
          .split("\n")
          .at(-1) ?? "");
    const unit = au ?? bu;
    const low = scale(a, unit);
    const high = b ? scale(b, bu ?? unit) : low;
    if (!low || high < low) continue;
    const yearly = /^\s*(?:lpa|(?:\/|per|an?|p\.?)\s*(?:year|yr|annum|a\b)|annual|yearly)/i;
    const per =
      /^lpa/i.test(unit ?? "") || yearly.test(after)
        ? "year"
        : /^\s*(?:(?:\/|per|an?|p\.?)\s*(?:month|mo\b|m\b)|monthly)/i.test(after)
          ? "month"
          : /^\s*(?:(?:\/|per|an?)\s*(?:hour|hr)|hourly)/i.test(after)
            ? "hour"
            : /stipend/i.test(lead)
              ? "month"
              : /\b(?:ctc|salary|base|compensation|annual|pay range)\b/i.test(`${lead} ${after}`)
                ? "year"
                : null;
    // "$50M raised" and "₹500 crore revenue" are not pay.
    if (!per || /^\s*(?:m|mn|bn|b|million|billion)\b/i.test(after)) continue;
    if (
      /\b(?:revenue|funding|raised|valuation|arr|customers|savings|budget|contracts?|deals?|quota|worth|loans?)\b/i.test(
        `${lead} ${after}`,
      )
    )
      continue;
    const code = sign.toLowerCase().replace(".", "");
    out.push({
      currency: CURRENCY[code] ?? code.toUpperCase(),
      low,
      high,
      per,
      excerpt: excerptAt(text, match.index, match[0].length - after.length),
    });
  }
  if (!out.length)
    for (const match of text.matchAll(LPA)) {
      const low = Number(match[1]) * 100_000;
      const high = match[2] ? Number(match[2]) * 100_000 : low;
      const excerpt = excerptAt(text, match.index, match[0].length);
      out.push({ currency: "INR", low, high, per: "year", excerpt });
    }
  return out;
}
export const payText = (pay: Pay) => {
  const amount = (value: number) =>
    value.toLocaleString(pay.currency === "INR" ? "en-IN" : "en-US");
  const range =
    pay.low === pay.high ? amount(pay.low) : `${amount(pay.low)} to ${amount(pay.high)}`;
  return `${pay.currency} ${range} per ${pay.per}`;
};

export function readMarks(
  text: string,
): { need: number; scale: number | null; percent: boolean; excerpt: string } | null {
  const points =
    find(text, /\bc?gpa\b[^.\d\n]{0,40}(\d(?:\.\d+)?)\s*(?:(?:\/|out of)\s*(\d+(?:\.\d+)?))?/i) ??
    find(
      text,
      /\b(\d(?:\.\d+)?)\s*(?:(?:\/|out of)\s*(\d+(?:\.\d+)?))?\s*\+?\s*(?:and above\s*|or above\s*)?c?gpa\b/i,
    );
  if (points) {
    const need = Number(points.match[1]);
    const scale = points.match[2] ? Number(points.match[2]) : need > 4 ? 10 : null;
    return { need, scale, percent: false, excerpt: points.excerpt };
  }
  const percent = find(
    text,
    /\b([5-9]\d)\s*%\s*(?:and above|or above|throughout|aggregate|marks|in (?:x|10th|12th|graduation))/i,
  );
  return (
    percent && {
      need: Number(percent.match[1]),
      scale: 100,
      percent: true,
      excerpt: percent.excerpt,
    }
  );
}

const STUDY =
  /\b(?:degree|bachelor|master['’]?s|b\.? ?tech|m\.? ?tech|b\.e|b\.s|m\.s|bca|mca|diploma|ph\.?d|graduat\w*|undergrad\w*|qualification|education|disciplines?|branch(?:es)?|stream|field|pursuing|students?|studying|major(?:s|ing)? in)\b/i;
const STUDY_SHORT = /\b(?:BE|BS|BSc|MS|MSc|ME)\b/;
/** "Strong engineering practices" is a skill. Only a line about study names a branch. */
export function readStudy(
  text: string,
): { excerpt: string; anyBranch: boolean; related: boolean } | null {
  const any = find(
    text,
    /\b(?:any (?:branch|discipline|stream|degree|engineering)|all branches|(?:or )?equivalent (?:practical |work )?experience|no degree|regardless of (?:degree|branch))\b[^.\n]{0,60}/i,
  );
  const named =
    /\b(?:computer science|computer engineering|software engineering|information technology|information systems|electrical|electronics|mechanical|civil engineering|mathematics|statistics|data science|CSE?\/?IT|CSE|ECE|EEE|engineering)\b[^.\n]{0,140}/i;
  let from = 0;
  for (const part of text.split(/(\n+|(?<=[a-z)]{3}[.!?])\s+)/)) {
    const match = part.match(named);
    if (match?.index !== undefined && (STUDY.test(part) || STUDY_SHORT.test(part))) {
      const excerpt = excerptAt(text, from + match.index, match[0].length);
      const related =
        /\b(?:related|similar|relevant|equivalent|quantitative|technical)\s+(?:technical |engineering |quantitative |stem )?(?:field|discipline|degree|branch|major|subject|stream)/i.test(
          part,
        );
      return { excerpt, anyBranch: Boolean(any), related };
    }
    from += part.length;
  }
  return any && { excerpt: any.excerpt, anyBranch: true, related: false };
}

/** Everything above plus the one-line facts, keyed by field name. */
export function readFacts(title: string, location: string, text: string): Record<string, Fact> {
  const facts: Record<string, Fact> = {};
  const add = (
    name: string,
    pattern: RegExp,
    value: (hit: Found) => Fact["value"],
    confidence?: Fact["confidence"],
  ) => {
    const hit = find(text, pattern);
    if (hit)
      facts[name] = { ...stated(value(hit), hit.excerpt), ...(confidence ? { confidence } : {}) };
  };
  const place = find(
    `${location}\n${title}`,
    /\b(remote|work from home|hybrid|on-?site|in[- ]office)\b/i,
  );
  if (place) facts.workplace = stated(workplaceName(place.text), place.excerpt);
  else
    add(
      "workplace",
      /\b(?:this (?:role|position|job) is (?:fully |100% )?(remote|hybrid|on-?site)|(fully remote|100% remote|remote[- ]first|work from home)|(hybrid) (?:work|role|model|position)|\d days (?:a|per) week (?:in|from) (?:the |our )?(office)|(on-?site|in[- ]office) (?:role|position|work))/i,
      (hit) => workplaceName(hit.text),
    );
  const kind = find(
    title,
    /\b(intern(?:ship)?|contract|part[- ]time|temporary|apprentice(?:ship)?|co-?op)\b/i,
  );
  if (kind)
    facts.employment_type = stated(
      kind.text.toLowerCase().replace(/^intern$/, "internship"),
      kind.excerpt,
    );
  else
    add(
      "employment_type",
      /\b(?:(?:employment|job|position|contract) type\s*:?\s*|(?:this|it) is an? |(?:role|position|job) is (?:an? )?|(?:looking for|hiring) an? )(full[- ]time|part[- ]time|contract|internship|temporary)\b|\b(full[- ]time|part[- ]time|contract|\d+[- ]month) (?:role|position|job|internship)\b/i,
      (hit) =>
        (
          hit.match[1] ?? (/internship/i.test(hit.text) ? "internship" : hit.match[2]!)
        ).toLowerCase(),
    );
  const years = readYears(text);
  if (years)
    facts.experience_years = stated(
      years.min === 0 && years.max
        ? `up to ${years.max}`
        : years.max
          ? `${years.min}-${years.max}`
          : `${years.min}+`,
      years.excerpt,
    );
  else
    add(
      "experience_years",
      /\b(?:freshers?|new grads?|recent graduates?|no (?:prior|previous) (?:work )?experience)\b[^.\n]{0,60}/i,
      () => "0+",
    );
  const batch = readBatches(`${title}\n${text}`);
  if (batch)
    facts.graduation_batch = stated(
      `${batch.years.join(", ")}${batch.open === "after" ? " or later" : batch.open === "before" ? " or earlier" : ""}`,
      batch.excerpt,
    );
  const study = readStudy(text);
  if (study) facts.education = stated(study.excerpt, study.excerpt);
  const marks = readMarks(text);
  if (marks)
    facts.minimum_marks = {
      value: marks.percent
        ? `${marks.need}%`
        : `${marks.need}${marks.scale ? ` out of ${marks.scale}` : ""}`,
      evidence: marks.excerpt,
      confidence: marks.scale ? "stated" : "unclear",
    };
  const pay = readPay(text);
  const monthly = pay.find((item) => item.per === "month");
  const other = pay.find((item) => item.per !== "month");
  if (monthly) facts.stipend = stated(payText(monthly), monthly.excerpt);
  if (other) facts.salary = stated(payText(other), other.excerpt);
  add(
    "backlogs",
    /\b(?:no|without|zero)\s+(?:active |current |standing |pending )?(?:backlogs?|arrears?)\b/i,
    () => "none allowed",
  );
  const month = String.raw`(?:jan|feb|mar|apr|may|june?|july?|aug|sep|oct|nov|dec)[a-z]*\.?`;
  add(
    "deadline",
    new RegExp(
      `\\b(?:appl(?:y|ications?)[^.\\n]{0,40}(?:by|before|until|close[sd]?(?: on)?|deadline)|(?:application )?deadline(?: is|:)?|last date(?: to apply)?(?: is|:)?|closing date(?: is|:)?)\\s*[^.\\n]{0,15}?((?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${month}|${month}\\s+\\d{1,2}(?:st|nd|rd|th)?)(?:,?\\s*20\\d\\d)?|\\d{4}-\\d\\d-\\d\\d|\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4})`,
      "i",
    ),
    (hit) => hit.match[1]!,
  );
  add(
    "start_date",
    new RegExp(
      `\\b(?:start(?:s|ing)?(?: date)?|commenc\\w+|joining(?: date)?)\\b[^.\\n]{0,25}?\\b(${month}\\s*(?:\\d{1,2},?\\s*)?20\\d\\d|immediate(?:ly)?)\\b`,
      "i",
    ),
    (hit) => hit.match[1]!,
  );
  add(
    "duration",
    /\b(\d{1,2}(?:\s*(?:-|–|to)\s*\d{1,2})?[- ](?:months?|weeks?))\b(?=[^.\n]{0,40}\b(?:intern\w*|contract|program))|(?:intern\w*|contract|duration)[^.\n]{0,40}?\b(\d{1,2}(?:\s*(?:-|–|to)\s*\d{1,2})?[- ](?:months?|weeks?))\b/i,
    (hit) => hit.match[1] ?? hit.match[2]!,
  );
  add(
    "bond",
    /\b(?:service (?:bond|agreement)|employment bond|\d+[- ](?:year|month)s? bond|bond (?:of|period)|training bond)\b[^.\n]{0,80}/i,
    () => true,
  );
  add(
    "college_permission",
    /\b(?:NOC|no[- ]objection certificate|college permission|permission from (?:the |your )?(?:college|university|institute))\b/i,
    () => true,
  );
  add(
    "full_time_offer",
    /\b(?:PPO|pre[- ]placement offer|full[- ]time (?:offer|conversion|opportunity)|convert\w* to full[- ]time)\b[^.\n]{0,80}/i,
    () => "possible",
    "conditional",
  );
  add(
    "work_authorization",
    /\b(?:security clearance|(?:us|u\.s\.) citizen\w*|citizenship (?:is )?required|(?:not|unable to|cannot|don't) (?:offer |provide |able to )?sponsor\w*|no (?:visa )?sponsorship|(?:must be |legally )?authori[sz]ed to work in|right to work in|eligible to work in)\b[^.\n]{0,80}/i,
    (hit) => hit.excerpt,
  );
  return facts;
}

const workplaceName = (word: string) =>
  /remote|home/i.test(word) ? "remote" : /hybrid|days/i.test(word) ? "hybrid" : "on-site";
