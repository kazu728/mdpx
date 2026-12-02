/** Loaded before mdpx, so that its pipes pass for a terminal of the size in MDPX_TTY. */
const [columns, rows] = process.env.MDPX_TTY!.split("x").map(Number);
Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
Object.assign(process.stdout, { isTTY: true, columns, rows });
