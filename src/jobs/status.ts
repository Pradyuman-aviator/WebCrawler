/** Tells whether one posting still takes applications, and how that is known. */
import type { App } from "../app.js";
import { visibleText } from "../content.js";
import { toCrawlError } from "../errors.js";
import type { Page } from "../pages.js";
import { excerptAt } from "../text.js";
import { canonicalUrl, readJobAddress } from "./address.js";
import { feedFor } from "./feeds.js";
import { readPostings } from "./posting.js";
import { findBoard } from "./site.js";
import type { Job } from "./store.js";

export type JobState = {
  state: "open" | "closed" | "unknown";
  evidence: string;
  url: string;
  job: Job | null;
  deadline: string | null;
};

const CLOSED =
  /\b(?:no longer (?:accepting|taking|open|available|active|posted)|(?:position|role|job|posting|vacancy|opening|requisition)s? (?:has been|is|was|have been) (?:now )?(?:filled|closed|expired|removed|archived)|applications? (?:are|is|have|has)(?: now| been)* closed|(?:job|posting|page) (?:not found|you(?:'|’)?re looking for)|this (?:job|posting) (?:does not|doesn(?:'|’)?t) exist)\b/i;
const APPLY =
  /\b(?:apply (?:now|for this|here|to this|online|today)|submit (?:your )?application|apply)\b/i;

export async function checkJob(app: App, input: string): Promise<JobState> {
  const { store } = app.jobs;
  const known = app.jobs.lookup(input);
  const url = known?.url ?? app.net.checkUrl(input).toString();
  const answer = (state: JobState["state"], evidence: string, deadline?: string | null) => {
    if (known && state !== "unknown") store.setState(known.id, state);
    return {
      state,
      evidence,
      url,
      job: known ?? null,
      deadline: deadline ?? known?.deadline_at ?? null,
    };
  };
  const past = (deadline: string | null) => deadline !== null && Date.parse(deadline) < Date.now();

  const board = app.jobs.boardOf(known, url);
  if (board) {
    try {
      const { job, url: feed } = await feedFor(board.kind).one(app.net, board.token, board);
      return past(job.deadlineAt)
        ? answer("closed", `The deadline ${job.deadlineAt} in ${feed} has passed.`, job.deadlineAt)
        : answer("open", `Listed in the employer's feed: ${feed}`, job.deadlineAt);
    } catch (error) {
      if (toCrawlError(error).code !== "not_found") throw error;
      return answer("closed", "The employer's feed no longer has this job.");
    }
  }
  let page: Page;
  try {
    page = await app.pages.load(url, { maxAgeMs: 0 });
  } catch (error) {
    const problem = toCrawlError(error);
    if (problem.code === "not_found") return answer("closed", problem.message);
    throw problem;
  }
  return judge(page, url, answer, past);
}

function judge(
  page: Page,
  url: string,
  answer: (state: JobState["state"], evidence: string, deadline?: string | null) => JobState,
  past: (deadline: string | null) => boolean,
): JobState {
  const text = visibleText(page.body);
  const closed = text.match(CLOSED);
  if (closed) return answer("closed", excerptAt(text, closed.index!, closed[0].length));
  const postings = readPostings(page.body, page.finalUrl);
  const [posting] = postings;
  if (postings.length === 1 && posting) {
    const { deadlineAt } = posting;
    return past(deadlineAt)
      ? answer("closed", `The page's own data says it was valid until ${deadlineAt}.`, deadlineAt)
      : answer("open", "The page still publishes this job as structured data.", deadlineAt);
  }
  // Many sites send visitors of a closed job back to the list.
  if (canonicalUrl(page.finalUrl) !== canonicalUrl(url) && !readJobAddress(page.finalUrl).jobId)
    return answer(
      "unknown",
      `The address now leads to ${page.finalUrl}, which is often a sign that the job closed.`,
    );
  const apply = findBoard(page) ? null : text.match(APPLY);
  return apply
    ? answer(
        "open",
        `The page still offers: "${excerptAt(text, apply.index!, apply[0].length).slice(0, 120)}"`,
      )
    : answer("unknown", "The page loads, but it does not say whether applications are open.");
}
