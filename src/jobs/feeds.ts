/**
 * Readers for employers' own public job feeds. SmartRecruiters is missing on
 * purpose: robots.txt on its API host refuses every reader but one, so its
 * career pages are read as ordinary web pages instead.
 */
import { CrawlError } from "../errors.js";
import type { Net } from "../net.js";
import { cleanCompany, htmlToText, oneLine, toIsoDate } from "../text.js";
import { boardUrl } from "./address.js";
import type { BoardKind, Listing, ListOptions, Question, RawJob } from "./types.js";

export type One = { url: string; job: RawJob; questions: Question[] | null };
export type Feed = {
  list(net: Net, token: string, options: ListOptions): Promise<Listing>;
  /** One posting with its full text. A closed posting throws "not_found". */
  one(net: Net, token: string, job: { jobId: string; url: string }): Promise<One>;
};

const slug = encodeURIComponent;
const join = (parts: Array<string | null | undefined>, by = "; ") =>
  [...new Set(parts.filter(Boolean))].join(by);
const listing = (url: string, company: string | null, jobs: RawJob[]): Listing => ({
  url,
  company,
  jobs,
  complete: true,
  total: jobs.length,
});

type GreenhouseJob = {
  id: number;
  title: string;
  company_name?: string;
  requisition_id?: string | null;
  location?: { name?: string };
  departments?: Array<{ name?: string }>;
  absolute_url: string;
  updated_at?: string;
  first_published?: string;
  application_deadline?: string | null;
  content?: string;
  questions?: Array<{
    label: string;
    required: boolean | null;
    fields: Array<{ type: string; values?: Array<{ label: string }> }>;
  }>;
};
const fromGreenhouse = (token: string, job: GreenhouseJob): RawJob => ({
  jobId: String(job.id),
  company: job.company_name ? cleanCompany(job.company_name) : null,
  title: oneLine(job.title),
  location: oneLine(job.location?.name ?? ""),
  url: job.absolute_url,
  applyUrl: `https://job-boards.greenhouse.io/${slug(token)}/jobs/${job.id}`,
  description: job.content ? htmlToText(job.content) : null,
  postedAt: toIsoDate(job.first_published),
  deadlineAt: toIsoDate(job.application_deadline),
  requisition: job.requisition_id || null,
  updatedToken: job.updated_at ?? null,
  extra: job.departments?.[0]?.name ? { department: job.departments[0].name } : {},
});
const greenhouse: Feed = {
  async list(net, token) {
    const url = `https://boards-api.greenhouse.io/v1/boards/${slug(token)}/jobs?content=true`;
    const body = await net.json<{ jobs: GreenhouseJob[] }>(url);
    const jobs = body.jobs.map((job) => fromGreenhouse(token, job));
    return listing(url, jobs.find((job) => job.company)?.company ?? null, jobs);
  },
  async one(net, token, { jobId }) {
    const url = `https://boards-api.greenhouse.io/v1/boards/${slug(token)}/jobs/${slug(jobId)}?questions=true`;
    const job = await net.json<GreenhouseJob>(url);
    const questions = job.questions?.map((question) => {
      const options = question.fields[0]?.values?.map((value) => value.label) ?? [];
      return {
        label: oneLine(question.label),
        required: Boolean(question.required),
        type: question.fields[0]?.type ?? "text",
        ...(options.length ? { options } : {}),
      };
    });
    return { url, job: fromGreenhouse(token, job), questions: questions ?? null };
  },
};

type LeverJob = {
  id: string;
  text: string;
  categories?: {
    location?: string;
    allLocations?: string[];
    commitment?: string;
    team?: string;
  };
  createdAt?: number;
  descriptionPlain?: string;
  lists?: Array<{ text: string; content: string }>;
  additionalPlain?: string;
  hostedUrl: string;
  applyUrl: string;
  workplaceType?: string;
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string };
};
const leverApi = (token: string) =>
  token.startsWith("eu/")
    ? `https://api.eu.lever.co/v0/postings/${slug(token.slice(3))}`
    : `https://api.lever.co/v0/postings/${slug(token)}`;
function fromLever(job: LeverJob): RawJob {
  const places = job.categories?.allLocations ?? [];
  const pay = job.salaryRange;
  const { commitment, team } = job.categories ?? {};
  const lists = (job.lists ?? []).map((list) => `${list.text}\n${htmlToText(list.content)}`);
  return {
    jobId: job.id,
    company: null,
    title: oneLine(job.text),
    location: places.length ? join(places) : (job.categories?.location ?? ""),
    url: job.hostedUrl,
    applyUrl: job.applyUrl,
    description: join([job.descriptionPlain, ...lists, job.additionalPlain], "\n\n").trim(),
    postedAt: toIsoDate(job.createdAt),
    deadlineAt: null,
    requisition: null,
    updatedToken: null,
    extra: {
      ...(commitment ? { employmentType: commitment } : {}),
      ...(team ? { department: team } : {}),
      ...(job.workplaceType && job.workplaceType !== "unspecified"
        ? { workplace: job.workplaceType }
        : {}),
      ...(pay?.min
        ? {
            salary: oneLine(
              `${pay.currency ?? ""} ${pay.min}-${pay.max ?? pay.min} ${(pay.interval ?? "").replace(/-/g, " ")}`,
            ),
          }
        : {}),
    },
  };
}
const lever: Feed = {
  async list(net, token) {
    const url = `${leverApi(token)}?mode=json`;
    return listing(url, null, (await net.json<LeverJob[]>(url)).map(fromLever));
  },
  async one(net, token, { jobId }) {
    const url = `${leverApi(token)}/${slug(jobId)}?mode=json`;
    return { url, job: fromLever(await net.json<LeverJob>(url)), questions: null };
  },
};

type AshbyJob = {
  id: string;
  title: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string }>;
  department?: string;
  employmentType?: string;
  workplaceType?: string | null;
  isListed?: boolean;
  isRemote?: boolean | null;
  publishedAt?: string;
  jobUrl: string;
  applyUrl: string;
  descriptionPlain?: string;
  descriptionHtml?: string;
  compensation?: { compensationTierSummary?: string | null };
};
const ashby: Feed = {
  async list(net, token) {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${slug(token)}?includeCompensation=true`;
    const body = await net.json<{ jobs: AshbyJob[] }>(url);
    const jobs = body.jobs
      .filter((job) => job.isListed !== false)
      .map((job) => {
        const workplace = job.workplaceType ?? (job.isRemote ? "Remote" : null);
        const salary = job.compensation?.compensationTierSummary;
        return {
          jobId: job.id,
          company: null,
          title: oneLine(job.title),
          location: join([job.location, ...(job.secondaryLocations ?? []).map((p) => p.location)]),
          url: job.jobUrl,
          applyUrl: job.applyUrl,
          description: job.descriptionPlain?.trim() || htmlToText(job.descriptionHtml ?? ""),
          postedAt: toIsoDate(job.publishedAt),
          deadlineAt: null,
          requisition: null,
          updatedToken: null,
          extra: {
            ...(job.employmentType ? { employmentType: job.employmentType } : {}),
            ...(workplace ? { workplace } : {}),
            ...(job.department ? { department: job.department } : {}),
            ...(salary ? { salary } : {}),
          },
        };
      });
    return listing(url, null, jobs);
  },
  async one(net, token, { jobId }) {
    // Ashby has no public address for a single posting.
    const all = await ashby.list(net, token, { max: 0 });
    const job = all.jobs.find((item) => item.jobId === jobId);
    if (!job) throw new CrawlError("not_found", "The employer's board no longer lists this job.");
    return { url: all.url, job, questions: null };
  },
};

type WorkdayList = {
  total: number;
  jobPostings: Array<{
    title?: string;
    externalPath?: string;
    locationsText?: string;
    postedOn?: string;
    bulletFields?: string[];
  }>;
};
type WorkdayDetail = {
  jobPostingInfo: {
    title: string;
    jobDescription?: string;
    location?: string;
    additionalLocations?: string[];
    startDate?: string;
    endDate?: string;
    timeType?: string;
    remoteType?: string;
    jobReqId?: string;
  };
};
/** The same public JSON that a Workday careers page loads for its visitors. */
const workday: Feed = {
  async list(net, token, { query, max }) {
    const [tenant, server, site] = token.split("/") as [string, string, string];
    const origin = `https://${tenant}.${server}.myworkdayjobs.com`;
    const url = `${origin}/wday/cxs/${slug(tenant)}/${slug(site)}/jobs`;
    const jobs: RawJob[] = [];
    let total = 0;
    for (let offset = 0; offset < max; offset += 20) {
      const page = await net.json<WorkdayList>(url, {
        method: "POST",
        json: { appliedFacets: {}, limit: 20, offset, searchText: query ?? "" },
      });
      // Only the first page carries the total on many tenants.
      total = Math.max(total, page.total ?? 0);
      for (const job of page.jobPostings) {
        if (!job.title || !job.externalPath) continue;
        const link = `${boardUrl("workday", token)}${job.externalPath}`;
        const requisition = job.externalPath.match(/_([^_/]+)$/)?.[1] ?? null;
        jobs.push({
          jobId: requisition ?? job.externalPath,
          company: null,
          title: oneLine(job.title),
          location: job.locationsText ?? "",
          url: link,
          applyUrl: `${link}/apply`,
          description: null,
          postedAt: null,
          deadlineAt: null,
          requisition: job.bulletFields?.[0] ?? requisition,
          updatedToken: null,
          extra: {},
        });
      }
      if (page.jobPostings.length < 20) break;
    }
    return { url, company: null, jobs, total, complete: jobs.length >= total && !query };
  },
  async one(net, token, { jobId, url: link }) {
    const [tenant, , site] = token.split("/") as [string, string, string];
    const page = new URL(link);
    const path = page.pathname.slice(page.pathname.indexOf(`/${site}/`) + site.length + 1);
    const url = `${page.origin}/wday/cxs/${slug(tenant)}/${slug(site)}${path.replace(/\/apply\/?$/, "")}`;
    const { jobPostingInfo: info } = await net.json<WorkdayDetail>(url);
    const job: RawJob = {
      jobId,
      company: null,
      title: oneLine(info.title),
      location: join([info.location, ...(info.additionalLocations ?? [])]),
      url: link,
      applyUrl: `${link.replace(/\/apply\/?$/, "")}/apply`,
      description: htmlToText(info.jobDescription ?? ""),
      postedAt: toIsoDate(info.startDate),
      deadlineAt: toIsoDate(info.endDate),
      requisition: info.jobReqId ?? jobId,
      updatedToken: null,
      extra: {
        ...(info.timeType ? { employmentType: info.timeType } : {}),
        ...(info.remoteType ? { workplace: info.remoteType } : {}),
      },
    };
    return { url, job, questions: null };
  },
};

const FEEDS: Record<BoardKind, Feed> = { greenhouse, lever, ashby, workday };
export const feedFor = (kind: BoardKind): Feed => FEEDS[kind];
export const isBoard = (kind: string): kind is BoardKind => kind in FEEDS;
