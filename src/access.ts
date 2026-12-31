/** Recognises pages that ask for a person: CAPTCHAs, bot checks and logins. */
import * as cheerio from "cheerio";

export type Wall = { kind: "captcha" | "login"; evidence: string };

const CHALLENGE =
  /(verify(?:ing)? (?:that )?you are (?:a )?human|are you a (?:human|robot)|i'?m not a robot|checking your browser|just a moment\.\.\.|attention required! \| cloudflare|enable javascript and cookies to continue|complete the (?:security check|captcha)|unusual traffic from your|press (?:&|and) hold to confirm|request unsuccessful\. incapsula|access to this page has been denied)/i;
const CHALLENGE_CODE =
  /(\/cdn-cgi\/challenge-platform\/h\/|cf-turnstile-response|_cf_chl_opt|captcha-delivery\.com|px-captcha|geo\.captcha-delivery|awsWafCookieDomainList|hcaptcha\.com\/captcha|\/_Incapsula_Resource)/i;
const LOGIN =
  /\b(?:sign in|log ?in|please authenticate)\b[^.\n]{0,40}\b(?:to (?:continue|view|see|access)|required|with your)\b|\byou must (?:be logged in|log ?in|sign in)\b/i;

/**
 * A page is only a wall when it has little else to offer. Many application
 * pages carry a CAPTCHA widget next to a full job description.
 */
export function findWall(status: number, html: string, finalUrl: string): Wall | null {
  if (status === 401)
    return { kind: "login", evidence: "The site answered 401 (sign-in required)." };
  if (!/<[a-z]/i.test(html)) return null;
  const $ = cheerio.load(html);
  const hasPassword = $("input[type=password]").length > 0;
  $("script,style,noscript,template").remove();
  const text = $("body").text().replace(/\s+/g, " ").trim();
  const title = $("title").first().text().trim();
  const short = text.length < 1500;
  const said = `${title}\n${text}`.match(CHALLENGE);
  if (said && short) return { kind: "captcha", evidence: said[0] };
  if (CHALLENGE_CODE.test(html) && text.length < 400)
    return { kind: "captcha", evidence: title || "The page contains only a bot check." };
  const login = `${title}\n${text}`.match(LOGIN);
  const path = /\/(?:login|signin|sign-in|auth|sso)(?:[/?#.]|$)/i.test(finalUrl);
  if (short && (hasPassword || login) && (path || hasPassword || (login && text.length < 600)))
    return { kind: "login", evidence: login?.[0] ?? (title || "The page is a sign-in form.") };
  return null;
}
