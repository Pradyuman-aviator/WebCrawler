/** The questions of a public application form. The form is read, never sent. */
import * as cheerio from "cheerio";
import type { App } from "../app.js";
import { CrawlError, toCrawlError } from "../errors.js";
import type { Page } from "../pages.js";
import { oneLine } from "../text.js";
import type { Question } from "./types.js";

export type FoundQuestions = { questions: Question[]; url: string; via: "api" | "form" };

export async function findQuestions(app: App, input: string): Promise<FoundQuestions> {
  const found = await app.jobs.extract(input);
  if (found.questions)
    return { questions: found.questions, url: found.fields.title!.source_url, via: "api" };
  const { apply_url: apply, url } = found.job;
  let problem: CrawlError | null = null;
  for (const address of new Set([apply, url])) {
    try {
      const page = await app.pages.load(address);
      const questions = formQuestions(page);
      if (questions.length) return { questions, url: page.finalUrl, via: "form" };
      const link = applyLink(page);
      if (!link) continue;
      const next = await app.pages.load(link);
      const inner = formQuestions(next);
      if (inner.length) return { questions: inner, url: next.finalUrl, via: "form" };
    } catch (error) {
      problem = toCrawlError(error);
      if (problem.code === "needs_user") throw problem;
    }
  }
  throw new CrawlError(
    "unreadable",
    `No public application form could be read${problem ? ` (${problem.message})` : ""}.`,
    "Tell the user that the questions are only visible on the application page.",
  );
}

function applyLink(page: Page): string | null {
  const $ = cheerio.load(page.body);
  const link = $("a[href]")
    .filter((_, el) => /^apply\b/i.test(oneLine($(el).text())))
    .first()
    .attr("href");
  try {
    return link && !link.startsWith("mailto:") ? new URL(link, page.finalUrl).toString() : null;
  } catch {
    return null;
  }
}

/** The largest form on the page that looks like an application. */
export function formQuestions(page: Page): Question[] {
  const $ = cheerio.load(page.body);
  let best: Question[] = [];
  $("form").each((_, form) => {
    if ($(form).find("input[type=password]").length) return;
    const text = `${$(form).text()} ${$(form).attr("action") ?? ""}`;
    if (!/resume|cv\b|apply|application|cover letter|linkedin/i.test(text)) return;
    const found = new Map<string, Question>();
    $(form)
      .find("input,select,textarea")
      .each((_, el) => {
        const type =
          el.tagName === "input" ? ($(el).attr("type") ?? "text").toLowerCase() : el.tagName;
        if (["hidden", "submit", "button", "image", "reset", "search"].includes(type)) return;
        const id = $(el).attr("id");
        const group = type === "radio" || type === "checkbox";
        const own = id
          ? $(form)
              .find("label")
              .filter((_, label) => $(label).attr("for") === id)
              .first()
          : $();
        const around = $(el).closest("label");
        const legend = $(el)
          .closest("fieldset,[role=group],[role=radiogroup]")
          .find("legend,label,.label")
          .first();
        const near = group && legend.length ? legend : own.length ? own : around;
        const raw =
          oneLine(near.clone().find("select,option,textarea").remove().end().text()) ||
          oneLine($(el).attr("aria-label") ?? $(el).attr("placeholder") ?? "");
        const label = raw.replace(/\s*[*✱]\s*$/, "").replace(/\s*\(required\)$/i, "");
        if (!label || label.length > 400) return;
        const required =
          $(el).attr("required") !== undefined ||
          $(el).attr("aria-required") === "true" ||
          /[*✱]\s*$|\(required\)$/i.test(raw);
        const known = found.get(label);
        const option = group
          ? oneLine((own.length ? own : around).text()) || $(el).attr("value")
          : null;
        const options =
          el.tagName === "select"
            ? $(el)
                .find("option")
                .toArray()
                .map((item) => oneLine($(item).text()))
                .filter((name) => name && !/^(?:select|choose|please)\b|^[-–]+$/i.test(name))
            : [];
        if (known) {
          if (option && option !== label) known.options = [...(known.options ?? []), option];
          return;
        }
        const first = option && option !== label ? [option] : options;
        found.set(label, {
          label,
          required,
          type,
          ...(first.length ? { options: first.slice(0, 60) } : {}),
        });
      });
    if (found.size > best.length) best = [...found.values()];
  });
  return best;
}
