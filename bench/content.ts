/**
 * Compares content extractors on a local copy of the WCXB benchmark.
 *
 *   npx tsx bench/content.ts <path-to-wcxb> <dev|test> [extractor,...]
 *
 * Pages and ground truth stay where they are; only scores are printed.
 * The score is the benchmark's own: word-level F1, averaged over pages.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { extractors } from "./extractors.js";

type Score = { id: string; type: string; p: number; r: number; f1: number; ms: number };

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

export function wordF1(predicted: string, reference: string) {
  const pred = words(predicted);
  const ref = words(reference);
  if (!ref.length) return pred.length ? { p: 0, r: 0, f1: 0 } : { p: 1, r: 1, f1: 1 };
  if (!pred.length) return { p: 0, r: 0, f1: 0 };
  const left = new Map<string, number>();
  for (const word of ref) left.set(word, (left.get(word) ?? 0) + 1);
  let hit = 0;
  for (const word of pred) {
    const count = left.get(word) ?? 0;
    if (count > 0) {
      hit += 1;
      left.set(word, count - 1);
    }
  }
  const p = hit / pred.length;
  const r = hit / ref.length;
  return { p, r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
}

const [, , root = "", split = "dev", names = Object.keys(extractors).join(","), shard] =
  process.argv;
const out = join(fileURLToPath(new URL(".", import.meta.url)), ".out");
const ids = readdirSync(join(root, split, "ground-truth"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.slice(0, -5))
  .sort();

if (shard) {
  const [index, of] = shard.split("/").map(Number) as [number, number];
  const scores: Record<string, Score[]> = {};
  const texts: Record<string, Record<string, string>> = {};
  for (const id of ids.filter((_, i) => i % of === index)) {
    const truth = JSON.parse(readFileSync(join(root, split, "ground-truth", `${id}.json`), "utf8"));
    const html = gunzipSync(readFileSync(join(root, split, "html", `${id}.html.gz`))).toString();
    const kind = truth._internal?.page_type;
    const type = (typeof kind === "string" ? kind : kind?.primary) ?? "article";
    for (const name of names.split(",")) {
      const started = performance.now();
      let text = "";
      try {
        text = await extractors[name]!(html, truth.url);
      } catch {
        // A crash counts as an empty result.
      }
      const ms = performance.now() - started;
      scores[name] ??= [];
      texts[name] ??= {};
      texts[name][id] = text;
      scores[name].push({ id, type, ms, ...wordF1(text, truth.ground_truth.main_content ?? "") });
    }
  }
  writeFileSync(join(out, `${split}-${index}.json`), JSON.stringify({ scores, texts }));
} else {
  mkdirSync(out, { recursive: true });
  const of = Math.max(2, Math.floor(availableParallelism() / 2));
  await Promise.all(
    Array.from(
      { length: of },
      (_, i) =>
        new Promise<void>((done, fail) => {
          const child = spawn(
            process.execPath,
            [...process.execArgv, fileURLToPath(import.meta.url), root, split, names, `${i}/${of}`],
            { stdio: ["ignore", "ignore", "inherit"] },
          );
          child.on("exit", (code) => (code ? fail(new Error(`shard ${i}: ${code}`)) : done()));
        }),
    ),
  );
  const parts = Array.from({ length: of }, (_, i) =>
    JSON.parse(readFileSync(join(out, `${split}-${i}.json`), "utf8")),
  );
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const types = [
    "article",
    "documentation",
    "service",
    "forum",
    "collection",
    "listing",
    "product",
  ];
  console.log(`${split}: ${ids.length} pages`);
  console.log(["extractor", "F1", "P", "R", "ms/page", ...types].join(" | "));
  for (const name of names.split(",")) {
    const all: Score[] = parts.flatMap((part) => part.scores[name] ?? []);
    const predictions = Object.assign({}, ...parts.map((part) => part.texts[name]));
    writeFileSync(join(out, `${split}-${name}.predictions.json`), JSON.stringify(predictions));
    const by = types.map((type) => {
      const some = all.filter(
        (s) => s.type === type || (type === "collection" && s.type === "category"),
      );
      return some.length ? mean(some.map((s) => s.f1)).toFixed(3) : "-";
    });
    console.log(
      [
        name,
        mean(all.map((s) => s.f1)).toFixed(4),
        mean(all.map((s) => s.p)).toFixed(3),
        mean(all.map((s) => s.r)).toFixed(3),
        mean(all.map((s) => s.ms)).toFixed(0),
        ...by,
      ].join(" | "),
    );
  }
}
