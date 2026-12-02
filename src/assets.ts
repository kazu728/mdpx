/** Beside this file's directory, both in src and in the bundle. */
export const assetUrl = (name: string): string => new URL(`../dist/assets/${name}`, import.meta.url).href;
