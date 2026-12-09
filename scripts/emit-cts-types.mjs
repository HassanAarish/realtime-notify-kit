#!/usr/bin/env node
/**
 * Creates CommonJS type declarations (.d.cts) next to the ES module ones (.d.ts), so
 * TypeScript projects that use require() get types too. The JavaScript itself stays a
 * single ES module build: Node 20.19+ can require() it.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const DIST = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "dist");

async function* declarationFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* declarationFiles(full);
    else if (entry.name.endsWith(".d.ts")) yield full;
  }
}

let count = 0;
for await (const file of declarationFiles(DIST)) {
  const source = await readFile(file, "utf8");
  const converted = source
    // Relative imports point at the sibling .d.cts files.
    .replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.js(["'])/g, "$1$2.cjs$3")
    // The source map points at the .d.ts map; CommonJS types don't need one.
    .replace(/\n\/\/# sourceMappingURL=.*$/m, "");
  await writeFile(file.replace(/\.d\.ts$/, ".d.cts"), converted);
  count += 1;
}
console.log(`emit-cts-types: wrote ${count} .d.cts files`);
