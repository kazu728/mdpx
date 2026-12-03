/** Loaded before pagecat, so that its pipes pass for a terminal of the size in PAGECAT_TTY. */
const [columns, rows] = process.env.PAGECAT_TTY!.split("x").map(Number);
Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
Object.assign(process.stdout, { isTTY: true, columns, rows });
