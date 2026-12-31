/** Every failure says what happened and what the caller can do next. */
export type ErrorCode =
  | "invalid_input"
  | "private_address"
  | "robots_disallowed"
  | "robots_unreachable"
  | "needs_user"
  | "forbidden"
  | "rate_limited"
  | "not_found"
  | "http_error"
  | "timeout"
  | "network"
  | "too_large"
  | "unsupported_type"
  | "not_configured"
  | "unreadable";

const NEXT: Record<ErrorCode, string> = {
  invalid_input: "Fix the input and call the tool again.",
  private_address: "Only public web addresses can be read. Use another URL.",
  robots_disallowed:
    "The site's robots.txt does not allow this page. Do not retry; use another source or ask the user to open it.",
  robots_unreachable: "The site's robots.txt could not be read. Try again later.",
  needs_user: "Stop and ask the user to open this page themselves.",
  forbidden: "The site refused automated access. Do not retry; ask the user to open the page.",
  rate_limited: "The site asked for a pause. Try again later or use another source.",
  not_found: "The page does not exist. Check the URL or search for the current one.",
  http_error: "The site answered with an error. Try again later.",
  timeout: "The site was too slow. Try once more later.",
  network: "The site could not be reached. Check the address or try later.",
  too_large: "The file is too large to read. Use a more specific page.",
  unsupported_type: "This is not a web page. Ask the user to open the file.",
  not_configured: "Tell the user which setting is missing.",
  unreadable: "No usable content was found. Try another page of the same site.",
};

export class CrawlError extends Error {
  readonly next: string;
  constructor(
    readonly code: ErrorCode,
    message: string,
    next?: string,
  ) {
    super(message);
    this.name = "CrawlError";
    this.next = next ?? NEXT[code];
  }
}

export function toCrawlError(error: unknown): CrawlError {
  if (error instanceof CrawlError) return error;
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof CrawlError) return cause;
    const code = (cause as NodeJS.ErrnoException).code ?? "";
    if (/TIMEOUT|ETIMEDOUT/.test(code) || cause.name === "TimeoutError")
      return new CrawlError("timeout", "The site did not answer in time.");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN")
      return new CrawlError("network", "The host name was not found.");
    if (/^(E[A-Z]+|UND_ERR\w*|ERR_\w+|CERT\w*|\w*CERT\w*)$/.test(code))
      return new CrawlError("network", `The connection failed (${code}).`);
  }
  return new CrawlError("unreadable", error instanceof Error ? error.message : String(error));
}
