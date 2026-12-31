/** Settings come from environment variables; every one has a working default. */
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const list = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
const flag = (on: "0" | "1") =>
  z
    .enum(["0", "1"])
    .default(on)
    .transform((value) => value === "1");

const Env = z.object({
  /** Where the SQLite database and crawl queues live. */
  DATA_DIR: z.string().default(join(homedir(), ".webcrawler")),
  /** "all", "core", or a comma-separated list of tool names. */
  TOOLS: z.string().default("all"),
  /** Largest result in characters, so one page cannot fill a small context. */
  MAX_RESULT_CHARS: z.coerce.number().int().min(1000).default(6000),
  /** Shortest pause between two requests to one host. robots.txt can raise it. */
  HOST_DELAY_MS: z.coerce.number().int().min(0).default(1000),
  /** "auto" renders a page only when plain HTML is not enough. */
  BROWSER: z.enum(["auto", "off"]).default("auto"),
  /** A Chrome, Edge or Chromium program, when the installed one is not found. */
  BROWSER_PATH: z.string().default(""),
  /** Local model for what rules cannot settle. */
  MODEL: z.string().default("qwen3.5:4b"),
  MODEL_URL: z.url().default("http://127.0.0.1:11434"),
  MODEL_ENABLED: flag("1"),
  /** Keep it equal to other users of the model, or Ollama reloads it each time. */
  MODEL_CONTEXT: z.coerce.number().int().default(12_288),
  MODEL_TIMEOUT_MS: z.coerce.number().int().default(90_000),
  /** Your own SearXNG. search_web says so when this is empty. */
  SEARXNG_URL: z.string().default(""),
  /** Check watched sources in the background while the server runs. */
  SCHEDULER: flag("0"),
  HTTP_HOST: z.string().default("127.0.0.1"),
  HTTP_PORT: z.coerce.number().int().default(3333),
  /** Extra host names accepted in the Host and Origin headers. */
  HTTP_ALLOWED_HOSTS: list,
  /** Tests only: hosts that may resolve to a private address. */
  ALLOW_PRIVATE_HOSTS: list,
});
export type Config = z.infer<typeof Env>;

const PREFIX = "WEBCRAWLER_";
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const own = Object.entries(env)
    .filter(([name, value]) => name.startsWith(PREFIX) && value !== undefined && value !== "")
    .map(([name, value]) => [name.slice(PREFIX.length), value]);
  const parsed = Env.safeParse(Object.fromEntries(own));
  if (!parsed.success)
    throw new Error(
      `Bad setting: ${parsed.error.issues.map((i) => `${PREFIX}${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return parsed.data;
}
