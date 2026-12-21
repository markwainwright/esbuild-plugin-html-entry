import { posix, relative, sep } from "node:path";

/** Like `path.relative`, but always with `/` separators, like esbuild's metafile and URL paths */
export function getRelativePosixPath(fromAbs: string, toAbs: string): string {
  return relative(fromAbs, toAbs).replaceAll(sep, posix.sep);
}
