import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const OUT = "dist";
const ASSETS = {
  "github-markdown-light.css": "node_modules/github-markdown-css/github-markdown-light.css",
  "github-markdown-dark.css": "node_modules/github-markdown-css/github-markdown-dark.css",
  "katex.min.css": "node_modules/katex/dist/katex.min.css",
  "mermaid.min.js": "node_modules/mermaid/dist/mermaid.min.js",
};
const FONTS = "node_modules/katex/dist/fonts";

async function bundle() {
  const { metafile } = await build({
    entryPoints: ["src/main.ts"],
    outdir: OUT,
    bundle: true,
    splitting: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node26",
    // An ES module has no require, which the bundled CommonJS packages call for Node's own modules.
    banner: { js: 'import{createRequire as __createRequire}from"node:module";const require=__createRequire(import.meta.url);' },
    metafile: true,
  });
  await chmod(join(OUT, "main.js"), 0o755);
  return Object.keys(metafile.inputs);
}

async function copyAssets() {
  await mkdir(join(OUT, "assets/fonts"), { recursive: true });
  for (const [name, from] of Object.entries(ASSETS)) await cp(from, join(OUT, "assets", name));
  for (const font of await readdir(FONTS)) {
    if (font.endsWith(".woff2")) await cp(join(FONTS, font), join(OUT, "assets/fonts", font));
  }
}

const packageDir = (path) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];

async function licenseOf(dir) {
  const { name, version, license } = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)/i.test(f));
  const text = file ? await readFile(join(dir, file), "utf8") : `License: ${license}\n`;
  return `${name} ${version}\n\n${text.trim()}\n`;
}

async function writeLicenses(paths) {
  const dirs = [...new Set(paths.map(packageDir).filter(Boolean))].sort();
  const licenses = await Promise.all(dirs.map(licenseOf));
  await writeFile(join(OUT, "THIRD-PARTY-LICENSES.txt"), licenses.join(`\n${"-".repeat(80)}\n\n`));
}

process.chdir(dirname(import.meta.dirname));
await rm(OUT, { recursive: true, force: true });
const inputs = await bundle();
await copyAssets();
await writeLicenses([...inputs, ...Object.values(ASSETS)]);
