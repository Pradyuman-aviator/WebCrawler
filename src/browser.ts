/** Renders pages that plain HTTP cannot read. */
import { CrawlError } from "./errors.js";

export type Rendered = { html: string; url: string; status: number; ms: number };
export interface Browser {
  render(url: string, options: { loadMore: number }): Promise<Rendered>;
  close(): Promise<void>;
}
export const noBrowser: Browser = {
  render: async () => {
    throw new CrawlError("not_configured", "This page needs a browser, and rendering is off.");
  },
  close: async () => {},
};
