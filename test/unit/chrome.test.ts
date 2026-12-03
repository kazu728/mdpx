import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import puppeteer from "puppeteer-core";
import { findOnPath, resolveExecutable } from "../../src/chrome.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pagecat-chrome-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("resolveExecutable", () => {
  const env = { PATH: process.env.PATH, override: process.env.PUPPETEER_EXECUTABLE_PATH };

  beforeEach(() => {
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
    process.env.PATH = root;
  });

  afterEach(() => {
    mock.restoreAll();
    process.env.PATH = env.PATH;
    if (env.override) process.env.PUPPETEER_EXECUTABLE_PATH = env.override;
  });

  test("uses the Chrome puppeteer names when it is installed", async () => {
    const chrome = join(root, "Google Chrome");
    await writeFile(chrome, "", { mode: 0o755 });
    mock.method(puppeteer, "executablePath", async () => chrome);

    assert.equal(await resolveExecutable(), chrome);
  });

  test("searches PATH when puppeteer names a Chrome that is not installed", async () => {
    await writeFile(join(root, "chromium"), "", { mode: 0o755 });
    mock.method(puppeteer, "executablePath", async () => join(root, "Google Chrome"));

    assert.equal(await resolveExecutable(), join(root, "chromium"));
  });

  test("searches PATH when puppeteer has no Chrome for this platform", async () => {
    await writeFile(join(root, "chromium"), "", { mode: 0o755 });
    mock.method(puppeteer, "executablePath", async () => {
      throw new Error("unsupported platform");
    });

    assert.equal(await resolveExecutable(), join(root, "chromium"));
  });

  test("finds nothing when neither exists", async () => {
    mock.method(puppeteer, "executablePath", async () => join(root, "Google Chrome"));

    assert.equal(await resolveExecutable(), null);
  });
});

describe("findOnPath", () => {
  test("skips relative entries, directories and non-executables, preferring earlier names over PATH order", async () => {
    const [local, first, second] = [join(root, "local"), join(root, "first"), join(root, "second")];
    await mkdir(local);
    await writeFile(join(local, "google-chrome"), "", { mode: 0o755 });
    await mkdir(join(first, "google-chrome"), { recursive: true });
    await writeFile(join(first, "chromium"), "", { mode: 0o644 });
    await writeFile(join(first, "chromium-browser"), "", { mode: 0o755 });
    await mkdir(second);
    await writeFile(join(second, "chromium"), "", { mode: 0o755 });
    const path = [relative(process.cwd(), local), first, second].join(delimiter);

    assert.equal(findOnPath(["google-chrome", "chromium", "chromium-browser"], path), join(second, "chromium"));
    assert.equal(findOnPath(["google-chrome"], path), null);
  });

  test("skips Snap launchers but not other wrapper scripts", async () => {
    const dir = root;
    await writeFile(join(dir, "snap"), "", { mode: 0o755 });
    await symlink(join(dir, "snap"), join(dir, "chromium"));
    await writeFile(join(dir, "chromium-browser"), '#!/bin/sh\nexec /snap/bin/chromium "$@"\n', { mode: 0o755 });
    await writeFile(join(dir, "google-chrome"), '#!/bin/sh\nexec /usr/lib/chromium/chromium "$@"\n', { mode: 0o755 });

    assert.equal(findOnPath(["chromium", "chromium-browser", "google-chrome"], dir), join(dir, "google-chrome"));
  });
});
