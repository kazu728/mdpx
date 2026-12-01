import { watch } from "node:fs";
import { basename, dirname } from "node:path";

const DEBOUNCE_MS = 20;

export function watchFile(path: string, onChange: () => void): { close(): void } {
  const name = basename(path).normalize("NFC").toLowerCase();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(dirname(path), (_event, changed) => {
    if (changed !== null && changed.normalize("NFC").toLowerCase() !== name) return;
    clearTimeout(debounce);
    debounce = setTimeout(onChange, DEBOUNCE_MS);
  });
  return {
    close() {
      clearTimeout(debounce);
      watcher.close();
    },
  };
}
