#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chrome, resolveExecutable } from "./chrome.ts";
import { resolveGeometry, type CellSize } from "./geometry.ts";
import { htmlControls, startHtml } from "./html/app.ts";
import { markdownScreencastControls, startMarkdownScreencast } from "./html/markdown.ts";
import { Page, resolveAssets } from "./page.ts";
import { Pipeline } from "./pipeline.ts";
import { Scheduler } from "./scheduler.ts";
import { markdownControls, sanitizeTerminalBlock, Term, type Key } from "./term.ts";
import { watchFile } from "./watch.ts";

const CELL_QUERY_MS = 200;
const GRAPHICS_QUERY_TIMEOUT_MS = 200;
const CHROME_CLOSE_TIMEOUT_MS = 1500;
const UNSUPPORTED_TERMINAL = "run this in a terminal that supports the kitty graphics protocol";
const USAGE = "usage: mdpx <file.md | file.html | file.htm | file.svg>";
const HTML_EXTENSIONS = new Set([".html", ".htm", ".svg"]);
const MARKDOWN_SCREENCAST = process.env.MDPX_SCREENCAST === "1";

function warn(msg: string): void {
  process.stderr.write(sanitizeTerminalBlock(`mdpx: ${msg}\n`));
}

function errorText(e: unknown): string {
  return e instanceof Error ? (e.stack ?? e.message) : String(e);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fail(msg: string): never {
  warn(msg);
  process.exit(1);
}

function resolveCliFile(argv: string[]): { path: string; html: boolean } {
  const arg = argv[0];
  if (!arg) fail(USAGE);
  const html = HTML_EXTENSIONS.has(extname(arg).toLowerCase());
  try {
    const resolved = resolve(arg);
    if (statSync(resolved).isFile()) return { path: realpathSync(resolved), html };
  } catch {}
  fail(`file not found: ${arg}`);
}

interface Session {
  term: Term;
  cell: CellSize;
  chrome: Chrome;
  tempDir(): Promise<string>;
  isShuttingDown(): boolean;
  shutdown(code: number, message?: string): Promise<never>;
}

interface App {
  key?(k: Key): void;
  resize(cell: CellSize): void;
  fileChanged(): void;
}

async function startMarkdown(mdPath: string, session: Session): Promise<App> {
  const { term, cell, chrome } = session;
  const mdDir = dirname(mdPath);
  const assets = resolveAssets();
  const dir = await session.tempDir();
  const page = chrome
    .launch()
    .then((browserPage) =>
      Page.open(browserPage, {
        mdDir,
        assets,
        dir,
        onReflow: () => pipeline.dispatch({ type: "fileChanged" }),
      }),
    )
    .catch((e) => session.shutdown(1, `cannot launch Chrome (${chrome.executablePath}): ${errorText(e)}`));

  const pipeline = new Pipeline({
    page,
    scheduler: new Scheduler(resolveGeometry(term.size(), cell)),
    term,
    mdPath,
    theme: "light",
    isShuttingDown: session.isShuttingDown,
    onFatal: (e) => session.shutdown(1, `Chrome failed: ${errorMessage(e)}`),
  });

  pipeline.dispatch({ type: "fileChanged" });
  return {
    key: (k) => {
      if (k.type === "theme") pipeline.toggleTheme();
      else if (k.type === "scroll") pipeline.dispatch({ type: "key", delta: k.delta });
    },
    resize: (c) => pipeline.dispatch({ type: "resize", geometry: resolveGeometry(term.size(), c) }),
    fileChanged: () => pipeline.dispatch({ type: "fileChanged" }),
  };
}

async function runApp(path: string, html: boolean): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) fail(UNSUPPORTED_TERMINAL);

  const chromeExecutable = await resolveExecutable();
  if (!chromeExecutable) {
    fail(
      "no Chrome or Chromium found. Install Google Chrome or a non-Snap Chromium, or point PUPPETEER_EXECUTABLE_PATH at one",
    );
  }

  const term = new Term(html ? htmlControls : MARKDOWN_SCREENCAST ? markdownScreencastControls : markdownControls);
  term.enableInput();

  const chrome = new Chrome(chromeExecutable);
  let dir: string | null = null;
  let app: App | null = null;
  let shuttingDown = false;

  async function shutdown(code: number, message?: string): Promise<never> {
    if (shuttingDown) return new Promise<never>(() => {});
    shuttingDown = true;
    try {
      term.restore();
      if (message) warn(message);
      await Promise.race([chrome.close(), sleep(CHROME_CLOSE_TIMEOUT_MS)]);
      if (dir) await rm(dir, { recursive: true, force: true });
    } catch {}
    process.exit(code);
  }

  term.onKey((k) => {
    if (k.type === "quit") return void shutdown(0);
    app?.key?.(k);
  });
  term.onResizeEvent(() => {
    void (async () => {
      if (shuttingDown) return;
      const c = await term.queryCellSize(CELL_QUERY_MS);
      if (c) app?.resize(c);
    })();
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void shutdown(0));
  process.on("uncaughtException", (e) => void shutdown(1, errorText(e)));
  process.on("unhandledRejection", (e) => void shutdown(1, errorText(e)));

  try {
    const cell = await term.queryCellSize(CELL_QUERY_MS);
    if (!cell || !(await term.queryKittyGraphics(GRAPHICS_QUERY_TIMEOUT_MS))) {
      return shutdown(1, UNSUPPORTED_TERMINAL);
    }
    const session: Session = {
      term,
      cell,
      chrome,
      tempDir: async () => (dir = await mkdtemp(join(tmpdir(), "mdpx-"))),
      isShuttingDown: () => shuttingDown,
      shutdown,
    };
    try {
      watchFile(path, () => app?.fileChanged());
    } catch (e) {
      return shutdown(1, `cannot watch the directory: ${errorMessage(e)}`);
    }
    term.enterAltScreen();
    if (html) app = startHtml(path, session);
    else if (MARKDOWN_SCREENCAST) app = await startMarkdownScreencast(path, session);
    else app = await startMarkdown(path, session);
  } catch (e) {
    return shutdown(1, errorText(e));
  }
}

const { path, html } = resolveCliFile(process.argv.slice(2));
runApp(path, html).catch((e) => fail(errorText(e)));
