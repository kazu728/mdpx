# pagecat

Show Markdown, HTML and SVG files in your terminal. The view updates every time you save.

Markdown is shown with GitHub's styling, math, Mermaid diagrams and highlighted code.

## Requirements

- A terminal that speaks the kitty graphics protocol (kitty, Ghostty, WezTerm)
- Google Chrome or Chromium — set `PUPPETEER_EXECUTABLE_PATH` if it is not found
- Node.js >= 26

## Install

```sh
npm install -g pagecat
```

## Usage

```sh
pagecat <file.md | file.html | file.htm | file.svg>
```

| Key | Action |
| --- | --- |
| Space `Ctrl-D` `Ctrl-U` | half page (Markdown) |
| `g` `G` | top / bottom (Markdown) |
| `t` | toggle theme, unless you are typing in the page |
| `q` | quit (Markdown) |
| `Ctrl-C` | quit |

The mouse works on the page too.
