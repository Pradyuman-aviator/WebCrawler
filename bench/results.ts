/** Keeps the last result of each benchmark in results.json. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("./results.json", import.meta.url));
export function saveResult(name: string, result: unknown): void {
  const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  all[name] = { on: new Date().toISOString().slice(0, 10), ...(result as object) };
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
  console.log(name, JSON.stringify(result, null, 1));
}
