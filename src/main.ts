#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chrome, resolveExecutable } from "./chrome.ts";
import { detectFileTransferBytes, type FrameGeometry } from "./geometry.ts";
import { markdownShell } from "./markdown/page.ts";
import { Page, type PageEvents } from "./page.ts";
import { sanitizeTerminalBlock, Terminal } from "./terminal.ts";
import { Viewer } from "./viewer.ts";
import { watchFile } from "./watch.ts";

const CELL_QUERY_MS = 200;
const GRAPHICS_QUERY_TIMEOUT_MS = 200;
const CHROME_CLOSE_TIMEOUT_MS = 1500;
const UNSUPPORTED_TERMINAL = "run this in a terminal that supports the kitty graphics protocol";
const USAGE = "usage: pagecat <file.md | file.html | file.htm | file.svg>";
const HTML_EXTENSIONS = new Set([".html", ".htm", ".svg"]);
const HTML_QUIT_KEYS = "\x03";
const MARKDOWN_QUIT_KEYS = `${HTML_QUIT_KEYS}q`;

function warn(msg: string): void {
  process.stderr.write(sanitizeTerminalBlock(`pagecat: ${msg}\n`));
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

async function runApp(path: string, html: boolean): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) fail(UNSUPPORTED_TERMINAL);

  const chromeExecutable = await resolveExecutable();
  if (!chromeExecutable) {
    fail(
      "no Chrome or Chromium found. Install Google Chrome or a non-Snap Chromium, or point PUPPETEER_EXECUTABLE_PATH at one",
    );
  }

  const terminal = new Terminal(html ? HTML_QUIT_KEYS : MARKDOWN_QUIT_KEYS, process.stdin, process.stdout);
  terminal.enableInput();

  const chrome = new Chrome(chromeExecutable);
  let viewer: Viewer | null = null;
  let shuttingDown = false;

  async function shutdown(code: number, message?: string): Promise<never> {
    if (shuttingDown) return new Promise<never>(() => {});
    shuttingDown = true;
    try {
      terminal.restore();
      if (message) warn(message);
      await Promise.race([chrome.close(), sleep(CHROME_CLOSE_TIMEOUT_MS)]);
    } catch {}
    process.exit(code);
  }

  async function openPage(geometry: FrameGeometry, events: PageEvents): Promise<Page> {
    const browserPage = await chrome
      .launch(geometry.scale)
      .catch((e) => shutdown(1, `cannot launch Chrome (${chrome.executablePath}): ${errorMessage(e)}`));
    browserPage.browser().once("disconnected", () => void shutdown(1, "Chrome exited"));
    return Page.open(browserPage, path, html ? null : markdownShell(path), geometry, events);
  }

  terminal.onQuit(() => void shutdown(0));
  terminal.onInput((input) => viewer?.input(input));
  terminal.onResizeEvent(() => {
    void (async () => {
      if (shuttingDown) return;
      const c = await terminal.queryCellSize(CELL_QUERY_MS);
      if (c) viewer?.resize(c);
    })();
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void shutdown(0));
  process.on("uncaughtException", (e) => void shutdown(1, errorText(e)));
  process.on("unhandledRejection", (e) => void shutdown(1, errorText(e)));

  try {
    const cell = await terminal.queryCellSize(CELL_QUERY_MS);
    if (!cell || !(await terminal.queryKittyGraphics(GRAPHICS_QUERY_TIMEOUT_MS))) {
      return shutdown(1, UNSUPPORTED_TERMINAL);
    }
    try {
      watchFile(path, () => viewer?.fileChanged());
    } catch (e) {
      return shutdown(1, `cannot watch the directory: ${errorMessage(e)}`);
    }
    terminal.enterAltScreen();
    viewer = new Viewer({
      terminal,
      cell,
      path,
      frameBytes: detectFileTransferBytes(),
      open: openPage,
      isShuttingDown: () => shuttingDown,
      fail: (e) => shutdown(1, `Chrome failed: ${errorMessage(e)}`),
    });
  } catch (e) {
    return shutdown(1, errorText(e));
  }
}

const { path, html } = resolveCliFile(process.argv.slice(2));
runApp(path, html).catch((e) => fail(errorText(e)));
