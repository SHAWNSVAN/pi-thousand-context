import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf-8"),
);

const MODULE_COMMENT = /^\/\/ (\S+\.(?:[cm]?[jt]sx?|json))$/;

function normalizeModulePathComment(line: string): string {
  const match = line.match(MODULE_COMMENT);
  if (!match) return line;
  const raw = match[1]!;
  const nodeModules = raw.match(/(?:^|[\\/])node_modules[\\/](.+)$/);
  if (nodeModules) return `// node_modules/${nodeModules[1]}`;
  const kernel = raw.match(/(?:^|[\\/])kernel[\\/](.+)$/);
  if (kernel) return `// kernel/${kernel[1]}`;
  if (raw.startsWith("src/")) return line;
  if (raw.startsWith("..") || raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    return `// ${path.basename(raw)}`;
  }
  return line;
}

async function normalizeDistComments(): Promise<void> {
  const dir = path.resolve("dist");
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".js")) continue;
    const file = path.join(dir, name);
    const text = await readFile(file, "utf8");
    const next = text.replace(/^\/\/ \S+\.(?:[cm]?[jt]sx?|json)$/gm, (line) => normalizeModulePathComment(line));
    if (next !== text) await writeFile(file, next, "utf8");
  }
}

export default defineConfig({
  entry: ["src/index.ts", "src/contract.ts"],
  format: ["esm"],
  target: "es2022",
  dts: false,
  sourcemap: true,
  clean: true,
  define: {
    CURRENT_VERSION: JSON.stringify(pkg.version),
  },
  external: [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
  ],
  noExternal: ["typebox"],
  onSuccess: normalizeDistComments,
});
