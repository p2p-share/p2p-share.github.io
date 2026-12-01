import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

const dist = resolve(globalThis.process.cwd(), "dist");
const html = await readFile(resolve(dist, "index.html"), "utf8");
const assets = [...html.matchAll(/(?:src|href)=["'](\/)?assets\/([^"']+)["']/g)].map((match) => match[2]);
if (!assets.length) throw new Error("Could not find HTML-referenced production assets.");

const budgets = {
  js: 1_800_000,
  css: 120_000,
};
const failures = [];
for (const asset of assets) {
  const file = resolve(dist, "assets", asset);
  const size = (await stat(file)).size;
  const type = asset.endsWith(".css") ? "css" : asset.endsWith(".js") ? "js" : undefined;
  if (!type) continue;
  const limit = budgets[type];
  const sizeMiB = (size / 1024 / 1024).toFixed(2);
  globalThis.console.log(`${basename(file)}: ${sizeMiB} MiB (${size.toLocaleString()} bytes) / ${limit.toLocaleString()} budget`);
  if (size > limit) failures.push(`${basename(file)} is ${size.toLocaleString()} bytes, over the ${limit.toLocaleString()} byte ${type} budget`);
}
if (failures.length) throw new Error(`Bundle budget exceeded:\n${failures.join("\n")}`);
