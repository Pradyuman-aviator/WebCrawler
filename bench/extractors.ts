/** The candidates. Each returns plain text for one page. */
import { Readability } from "@mozilla/readability";
import * as cheerio from "cheerio";
import { Defuddle } from "defuddle/node";
import smoothie from "dom-smoothie-js";
import { parseHTML } from "linkedom";
import { extract as trafilatura } from "trafilatura";
import { htmlToText } from "../src/text.js";

type Extractor = (html: string, url: string) => string | Promise<string>;

export const extractors: Record<string, Extractor> = {
  // useAsync would let Defuddle call other servers on its own.
  defuddle: async (html, url) => {
    const { document } = parseHTML(html);
    const found = await Defuddle(document as unknown as Document, url, { useAsync: false });
    return htmlToText(found.content);
  },
  readability: (html) => {
    const { document } = parseHTML(html);
    const found = new Readability(document as unknown as Document).parse();
    return htmlToText(found?.content ?? "");
  },
  "dom-smoothie": (html, url) => {
    const found = new smoothie.Readability(html, url, {
      candidate_select_mode: "DomSmoothie",
    }).parse();
    return htmlToText(found.content ?? "");
  },
  "rs-trafilatura": (html, url) => {
    const found = trafilatura(html, { url }) as { contentText?: string };
    return found.contentText ?? "";
  },
  "strip-boilerplate": (html) => {
    const $ = cheerio.load(html);
    $("script,style,noscript,nav,header,footer,aside,form,svg,iframe,[hidden]").remove();
    const main = $("main,[role=main],article").first();
    return htmlToText((main.length ? main : $("body")).html() ?? "");
  },
};
