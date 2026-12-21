import { dirname, extname, resolve } from "node:path";

import { build, type BuildOptions } from "esbuild";

import { getRelativePosixPath } from "./posix-path.ts";
import { getWorkingDirAbs } from "./working-dir.ts";

type PublicPathContext =
  | {
      readonly type: "absolute";
      readonly publicPath: string;
      readonly outDirAbs: string;
    }
  | {
      readonly type: "relative";
      readonly htmlOutputDirAbs: string;
    };

/**
 * Returns a context object for a single HTML entry point file that can be passed to `getPublicPath`
 * to generate public paths for all subresources appearing in that HTML file. This is expensive so
 * should only be called once per HTML file.
 */
export async function getPublicPathContext(
  htmlPathAbs: string,
  htmlEntryPointPathsAbs: ReadonlySet<string>,
  buildOptions: BuildOptions
): Promise<PublicPathContext> {
  const { publicPath, outdir } = buildOptions;
  const workingDirAbs = getWorkingDirAbs(buildOptions);

  if (publicPath) {
    return {
      type: "absolute",
      publicPath,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted in plugin setup()
      outDirAbs: resolve(workingDirAbs, outdir!),
    };
  }

  // HACK: Run esbuild (without writing to disk) to determine what the output path will be
  // (a function of entryPoints, entryNames, outbase, outdir etc) instead of re-implementing that
  // logic
  const { entryPoints, outbase, entryNames } = buildOptions;
  const { metafile } = await build({
    absWorkingDir: workingDirAbs,
    entryPoints,
    loader: Object.fromEntries(
      Array.from(htmlEntryPointPathsAbs, pathAbs => [extname(pathAbs), "copy"] as const)
    ),
    bundle: false,
    write: false,
    metafile: true,
    outdir,
    outbase,
    entryNames,
  });

  const htmlPathRel = getRelativePosixPath(workingDirAbs, htmlPathAbs);
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- reliable esbuild behaviour
  const outputPathRel = Object.entries(metafile.outputs).find(
    ([, output]) => output.inputs[htmlPathRel]
  )![0];

  return {
    type: "relative",
    htmlOutputDirAbs: dirname(resolve(workingDirAbs, outputPathRel)),
  };
}

/** Joins the same way as esbuild, which may be a URL so can't use `path.join` */
function joinWithPublicPath(publicPath: string, pathRel: string) {
  const separator = publicPath.endsWith("/") ? "" : "/";
  return `${publicPath}${separator}${pathRel}`;
}

export function getPublicPath(context: PublicPathContext, outputPathAbs: string): string {
  if (context.type === "absolute") {
    return joinWithPublicPath(
      context.publicPath,
      getRelativePosixPath(context.outDirAbs, outputPathAbs)
    );
  }

  return getRelativePosixPath(context.htmlOutputDirAbs, outputPathAbs);
}
