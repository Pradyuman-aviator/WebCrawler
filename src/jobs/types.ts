export type BoardKind = "greenhouse" | "lever" | "ashby" | "workday";
export type SourceKind = BoardKind | "site" | "page";

/** One opening as a source lists it, before anything is judged. */
export type RawJob = {
  /** The source's own id, or null when only the address names the job. */
  jobId: string | null;
  company: string | null;
  title: string;
  location: string;
  url: string;
  applyUrl: string;
  /** null means the list left it out and it must be read separately. */
  description: string | null;
  postedAt: string | null;
  deadlineAt: string | null;
  requisition: string | null;
  /** Changes when the employer edits the posting. */
  updatedToken: string | null;
  extra: {
    employmentType?: string;
    workplace?: string;
    department?: string;
    salary?: string;
    /** False when the list gives no address for this job, so `url` is the list. */
    linked?: false;
  };
};
export type Question = { label: string; required: boolean; type: string; options?: string[] };
export type Listing = {
  company: string | null;
  jobs: RawJob[];
  /** The address the list was read from. */
  url: string;
  /** False when a limit stopped the read, so missing jobs mean nothing. */
  complete: boolean;
  /** How many jobs the source says it has, when it says so. */
  total: number | null;
};
export type ListOptions = { query?: string; max: number };
