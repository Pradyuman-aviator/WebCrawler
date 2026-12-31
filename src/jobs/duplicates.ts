/**
 * Compares two listings on the signals that identify an opening. Only strong
 * proof makes a pair "same". Doubtful pairs are grouped for a person to see.
 */
import { z } from "zod";
import { isQuoted } from "../evidence.js";
import type { Model } from "../model.js";
import { clip, companyKey, flat } from "../text.js";
import { canonicalUrl, readJobAddress } from "./address.js";
import { readBatches } from "./facts.js";
import { countriesIn, isRemote, matchesPlace } from "./places.js";
import { readRequirements } from "./requirements.js";
import { normalizeTitle } from "./titles.js";

export type Listed = {
  company: string;
  title: string;
  location: string;
  url: string;
  applyUrl: string;
  requisition: string | null;
  description: string;
};
export type Verdict = { result: "same" | "review" | "different"; score: number; reasons: string[] };

export function compare(a: Listed, b: Listed): Verdict {
  const reasons: string[] = [];
  const done = (result: Verdict["result"], score: number, reason: string): Verdict => ({
    result,
    score: Math.round(score * 100) / 100,
    reasons: [reason, ...reasons],
  });
  const [one, two] = [a, b].map((job) => addressesOf(job)) as [Set<string>, Set<string>];
  if ([...one].some((key) => two.has(key))) return done("same", 1, "Same application address.");

  const sameCompany =
    companyKey(a.company) === companyKey(b.company) && companyKey(a.company) !== "";
  const title = titleMatch(a.title, b.title);
  // Titles settle most pairs, and comparing the texts is the slow part.
  if (!sameCompany && title < 0.8) return done("different", 0, "Different companies.");
  const ids = [a.requisition, b.requisition].map((id) => (id ? flat(id) : null));
  if (sameCompany) {
    // One number may cover several places or languages, each its own opening.
    if (ids[0] && ids[0] === ids[1] && title >= 0.5) {
      const apart = title < 0.8 || placeMatch(a.location, b.location) === "different";
      return apart
        ? done(
            "review",
            0.8,
            `Same requisition number ${a.requisition}, but another title or place.`,
          )
        : done("same", 0.98, `Same requisition number ${a.requisition}.`);
    }
    if (title < 0.5) return done("different", 0.1, "Different titles.");
    if (levelOf(a.title) !== levelOf(b.title))
      return done("different", 0.2, "Different levels in the title.");
  }
  const text = similarity(a.description, b.description);
  if (text !== null) reasons.push(`Descriptions are ${Math.round(text * 100)}% alike.`);
  if (!sameCompany)
    // An agency or a parent company may repost a job under its own name.
    return text !== null && text >= 0.85
      ? done("review", text * 0.8, "Different company names, nearly the same text.")
      : done("different", 0, "Different companies.");

  const batches = [a, b].map((job) =>
    readBatches(`${job.title}\n${job.description}`)?.years.join(),
  );
  if (batches[0] && batches[1] && batches[0] !== batches[1])
    return done("different", 0.2, "Different graduation batches.");

  const place = placeMatch(a.location, b.location);
  const skills = skillMatch(a.description, b.description);
  const score =
    title * 0.35 +
    (text ?? 0.5) * 0.35 +
    (skills ?? 0.5) * 0.15 +
    (place === "same" ? 0.15 : place === "unknown" ? 0.07 : 0);
  reasons.push(
    place === "same"
      ? "Same place."
      : place === "unknown"
        ? "The place is not clear."
        : "Different places.",
  );
  // Two numbers from one employer are two openings, however alike they read.
  const [here, there] = [a, b].map(boardJob);
  const twoOnBoard = here && there && here.board === there.board && here.id !== there.id;
  if (twoOnBoard || (ids[0] && ids[1] && ids[0] !== ids[1]))
    return text !== null && text >= 0.95 && title === 1 && place === "same"
      ? done("review", score * 0.8, "Same text and place, but different job numbers.")
      : done("different", score * 0.5, "Different job numbers.");
  if (title >= 0.95 && place === "same" && text !== null && text >= 0.8)
    return done("same", score, "Same company, title, place and text.");
  if (score >= 0.62)
    return done(
      "review",
      score,
      place === "different"
        ? "Same job in another place, or a second opening."
        : "Likely the same job.",
    );
  return done("different", score, "Too little in common.");
}

function boardJob(job: Listed): { board: string; id: string } | null {
  try {
    const { board, jobId } = readJobAddress(job.url);
    return board && jobId ? { board: `${board.kind}:${board.token}`, id: jobId } : null;
  } catch {
    return null;
  }
}
const addressesOf = (job: Listed) =>
  new Set(
    [job.url, job.applyUrl].flatMap((url) => {
      try {
        const address = readJobAddress(url);
        // The front page of a site names no job.
        return new URL(canonicalUrl(url)).pathname === "/" && !address.jobId
          ? []
          : [
              address.key.replace(/\/(?:apply|application)$/, ""),
              // Greenhouse numbers are the same on the employer's own site.
              ...(address.board?.kind === "greenhouse" || new URL(url).searchParams.has("gh_jid")
                ? address.jobId
                  ? [`greenhouse:${address.jobId}`]
                  : []
                : []),
            ];
      } catch {
        return [];
      }
    }),
  );

const wordsOf = (text: string) => normalizeTitle(text).split(" ").filter(Boolean);
function titleMatch(a: string, b: string): number {
  const [one, two] = [new Set(wordsOf(a)), new Set(wordsOf(b))];
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared / Math.max(one.size, two.size, 1);
}
/** "Engineer II" and "Engineer III", or "Senior" and none, are not one job. */
const levelOf = (title: string) =>
  (
    title
      .toLowerCase()
      .match(
        /\b(?:intern(?:ship)?|junior|jr|senior|sr|staff|principal|lead|manager|director|head|i{1,3}|iv|v|\d)\b/g,
      ) ?? []
  )
    .map((word) =>
      word
        .replace(/^jr$/, "junior")
        .replace(/^sr$/, "senior")
        .replace(/^internship$/, "intern"),
    )
    .sort()
    .join();

/** Shared five-word runs, against the shorter text. null when one is missing. */
export function similarity(a: string, b: string): number | null {
  const [one, two] = [runs(a), runs(b)];
  if (one.size < 20 || two.size < 20) return null;
  let shared = 0;
  for (const run of one) if (two.has(run)) shared += 1;
  return shared / (one.size + two.size - shared);
}
function runs(text: string): Set<string> {
  const words = wordsOf(text);
  return new Set(words.slice(4).map((_, i) => words.slice(i, i + 5).join(" ")));
}

function skillMatch(a: string, b: string): number | null {
  const [one, two] = [a, b].map(
    (text) => new Set(readRequirements(text).flatMap((r) => r.skills)),
  ) as [Set<string>, Set<string>];
  if (!one.size || !two.size) return null;
  const shared = [...one].filter((skill) => two.has(skill)).length;
  return shared / (one.size + two.size - shared);
}

function placeMatch(a: string, b: string): "same" | "different" | "unknown" {
  if (!a.trim() || !b.trim()) return "unknown";
  if (flat(a) === flat(b)) return "same";
  if (isRemote(a) !== isRemote(b)) return "different";
  const parts = (text: string) =>
    text
      .split(/[;,/|]/)
      .map((part) => part.trim())
      .filter((part) => part.length > 2 && !/^(?:remote|hybrid|on-?site)$/i.test(part));
  // Compare the first part, the city; a shared country alone says little.
  // In "Remote, Israel" the first part is the country, and it has to agree.
  const [first, second] = [parts(a)[0] ?? "", parts(b)[0] ?? ""];
  if (matchesPlace(b, first) || matchesPlace(a, second))
    return countriesIn(first).size || first === second ? "same" : "unknown";
  return "different";
}

const Opinion = z.object({
  same: z.boolean().nullable(),
  quote_a: z.string().max(300),
  quote_b: z.string().max(300),
});
/** A hint for a pair the rules leave open. It never merges anything. */
export async function askSame(model: Model, a: Listed, b: Listed): Promise<string | null> {
  const show = (job: Listed) =>
    `${job.title}\n${job.company}\n${job.location}\n${(job.description ?? "").slice(0, 3500)}`;
  const [one, two] = [show(a), show(b)];
  const answer = await model.ask({
    task: `Are posting A and posting B the same job opening? Different duties, team, level or city mean they are not. Answer "same" (true, false, or null when unsure) with the words that decide it, copied exactly from A as "quote_a" and from B as "quote_b".`,
    page: `POSTING A\n${one}\n\nPOSTING B\n${two}`,
    schema: Opinion,
  });
  if (!answer || answer.same === null) return null;
  // An opinion without words from both postings is not worth showing.
  if (!isQuoted(answer.quote_a, one) || !isQuoted(answer.quote_b, two)) return null;
  return `${answer.same ? "Same" : "Different"}: "${clip(answer.quote_a, 120)}" and "${clip(answer.quote_b, 120)}"`;
}
