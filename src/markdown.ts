import markdownItKatex from "@vscode/markdown-it-katex";
import katex from "katex";
import markdownit, { type MarkdownIt, type Token } from "markdown-it";
import { githubAlerts } from "./alerts.ts";
import taskLists from "markdown-it-task-lists";
import {
  bundledLanguagesInfo,
  createHighlighter,
  type BundledLanguage,
  type Highlighter,
} from "shiki";

const THEMES = { light: "github-light", dark: "github-dark" } as const;

const LANGS = [
  "bash", "c", "cpp", "css", "diff", "dockerfile", "go", "graphql", "html",
  "java", "javascript", "json", "jsonc", "jsx", "kotlin", "lua", "make",
  "markdown", "nix", "php", "python", "ruby", "rust", "scala", "sql", "swift",
  "toml", "tsx", "typescript", "xml", "yaml",
] satisfies BundledLanguage[];

const languageByName = new Map<string, BundledLanguage>();
for (const info of bundledLanguagesInfo) {
  const names = [info.id, ...(info.aliases ?? [])];
  if (names.some((name) => (LANGS as readonly string[]).includes(name))) {
    for (const name of names) languageByName.set(name, info.id as BundledLanguage);
  }
}

interface Renderer {
  highlighter: Highlighter;
  md: MarkdownIt;
}

let rendererPromise: Promise<Renderer> | null = null;
function getRenderer(): Promise<Renderer> {
  return (rendererPromise ??= createHighlighter({ themes: Object.values(THEMES), langs: [] }).then((highlighter) => ({
    highlighter,
    md: createMarkdown(highlighter),
  })));
}

function fenceLanguage(token: Token): string {
  return token.info.trim().split(/\s+/g)[0]!;
}

function createMarkdown(highlighter: Highlighter): MarkdownIt {
  const md = markdownit({ html: true, linkify: true });
  md.linkify.set({ urlAuth: true });
  md.use(taskLists);
  md.use(githubAlerts);
  md.use(markdownItKatex.default, { katex, strict: false });

  const escape = md.utils.escapeHtml;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!;
    const lang = fenceLanguage(token);
    if (lang === "mermaid") return `<pre class="mermaid">${escape(token.content)}</pre>\n`;
    if (lang === "math") return md.renderer.rules.math_block!(tokens, idx, options, env, self);
    const toHtml = (l: string) =>
      highlighter.codeToHtml(token.content, { lang: l, themes: THEMES, defaultColor: false, rootStyle: false });
    try {
      return toHtml(lang || "text") + "\n";
    } catch {
      return toHtml("text") + "\n";
    }
  };

  return md;
}

export async function renderMarkdown(markdown: string): Promise<string> {
  const { highlighter, md } = await getRenderer();
  const tokens = md.parse(markdown, {});
  const languages = new Set<BundledLanguage>();
  for (const token of tokens) {
    if (token.type !== "fence") continue;
    const language = languageByName.get(fenceLanguage(token));
    if (language) languages.add(language);
  }
  if (languages.size > 0) await highlighter.loadLanguage(...languages);
  return md.renderer.render(tokens, md.options, {});
}
