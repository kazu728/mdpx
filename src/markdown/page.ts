import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page as BrowserPage } from "puppeteer-core";
import { assetUrl } from "../assets.ts";
import { filePath, type Shell } from "../page.ts";
import { startDocument, type DocumentConfig } from "./document.ts";
import { renderMarkdown } from "./render.ts";

const READY_TIMEOUT_MS = 15000;
const READY_POLL_MS = 20;
const FOLLOWING_BINDING = "__pagecatFollowing";
const MARK_MS = 1500;
const MARK_COLOR = "#2f81f7";
const ARTICLE_MAX_WIDTH_CSS = 980;

function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline' file:",
    "img-src file: data: https: http:",
    "font-src file:",
    "connect-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}

export function markdownShell(mdPath: string): Shell {
  const nonce = randomUUID();
  const config: DocumentConfig = {
    mermaidJs: assetUrl("mermaid.min.js"),
    nonce,
    followingBinding: FOLLOWING_BINDING,
    markMs: MARK_MS,
  };
  const html = `<!doctype html>
<html lang="en">
<head>
<link rel="stylesheet" href="${assetUrl("github-markdown.css")}">
<link rel="stylesheet" href="${assetUrl("katex.min.css")}">
<style>
  html, body { margin: 0; padding: 0; }
  @media (prefers-color-scheme: light) {
    html { background: #ffffff; }
    .shiki span { color: var(--shiki-light); }
  }
  @media (prefers-color-scheme: dark) {
    html { background: #0d1117; }
    .shiki span { color: var(--shiki-dark); }
  }
  .markdown-body { box-sizing: border-box; min-width: 200px; max-width: ${ARTICLE_MAX_WIDTH_CSS}px; margin: 0 auto; padding: 32px; }
  .markdown-body > .pagecat-changed { box-shadow: -12px 0 0 0 var(--bgColor-default), -16px 0 0 0 ${MARK_COLOR}; }
  .markdown-body .katex-display { overflow-x: auto; overflow-y: hidden; padding: 6px 0; }
</style>
</head>
<body>
<article class="markdown-body"></article>
<script nonce="${nonce}">(${startDocument})(${JSON.stringify(config)});</script>
</body>
</html>
`;
  return {
    html,
    contentSecurityPolicy: contentSecurityPolicy(nonce),
    followingBinding: FOLLOWING_BINDING,
    fill: (page) => fill(page, mdPath),
  };
}

async function fileVersion(url: string): Promise<string> {
  const path = filePath(url);
  if (path === null) return "";
  try {
    const { mtimeMs, size } = await stat(path);
    return `${mtimeMs}:${size}`;
  } catch {
    return "missing";
  }
}

async function untilReady(page: BrowserPage): Promise<void> {
  const end = performance.now() + READY_TIMEOUT_MS;
  while (!(await page.evaluate(() => window.__pagecatDocument !== undefined).catch(() => false))) {
    if (performance.now() > end) throw new Error("the Markdown page did not start");
    await sleep(READY_POLL_MS);
  }
}

/** A file that cannot be read, as while an editor replaces it, leaves the page as it is. */
async function fill(page: BrowserPage, mdPath: string): Promise<boolean> {
  let html: string;
  try {
    html = await renderMarkdown(await readFile(mdPath, "utf8"));
  } catch {
    return false;
  }
  await untilReady(page);
  const images = await page.evaluate((h) => window.__pagecatDocument!.prepare(h), html);
  const versions = await Promise.all(images.map(fileVersion));
  return page.evaluate((v) => window.__pagecatDocument!.show(v), versions);
}
