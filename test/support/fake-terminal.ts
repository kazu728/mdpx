import { EventEmitter } from "node:events";
import type { ScreenSize } from "../../src/geometry.ts";

export class FakeTerminal {
  readonly written: string[] = [];
  readonly stdin = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {} });
  readonly stdout = Object.assign(new EventEmitter(), {
    columns: 0,
    rows: 0,
    write: (data: string, written?: () => void) => {
      this.written.push(data);
      written?.();
    },
  });

  constructor(screen: ScreenSize = { cols: 104, rows: 33 }) {
    this.resize(screen);
  }

  resize({ cols, rows }: ScreenSize): void {
    Object.assign(this.stdout, { columns: cols, rows });
    this.stdout.emit("resize");
  }

  type(bytes: string | Buffer): void {
    this.stdin.emit("data", Buffer.from(bytes));
  }
}
