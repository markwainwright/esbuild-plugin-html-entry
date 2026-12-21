import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

import type { BuildOptions, Metafile, OutputFile, build } from "esbuild";

import { getWorkingDirAbs } from "./working-dir.ts";

type Format = "esm" | "iife" | "any";

export type BuildFn = typeof build;

/** For ESM and IIFE, relative paths of subresources to build */
export type SubBuildInput = Record<Format, Set<string>>;

export interface SubBuildResult {
  /**
   * For ESM and IIFE, a map of subresource entry point relative path to absolute output paths for
   * main (JS or CSS) and CSS bundle
   */
  readonly outputPathsAbs: Record<
    Format,
    Map<string, { readonly main: string; readonly cssBundle?: string }>
  >;
  readonly outputFiles: OutputFile[];
  readonly inputs: Metafile["inputs"];
  readonly outputs: Metafile["outputs"];
}

const EMPTY_BUILD_RESULT = {
  outputPathsAbs: new Map(),
  outputFiles: [],
  inputs: {},
  outputs: {},
};

function isEqual(a: Uint8Array, b: Uint8Array) {
  return a.byteLength === b.byteLength && a.every((value, index) => b[index] === value);
}

/**
 * Returns the path of a sub-build output file that has the same path as a main build output file
 * but different contents. Main build contents are read from disk if `mainOutputFiles` is undefined
 */
export async function findOutputFileCollision(
  mainOutputPathsAbs: ReadonlySet<string>,
  mainOutputFiles: OutputFile[] | undefined,
  subBuildOutputFiles: OutputFile[]
): Promise<string | undefined> {
  for (const outputFile of subBuildOutputFiles) {
    if (!mainOutputPathsAbs.has(outputFile.path)) {
      continue;
    }

    const mainContents =
      mainOutputFiles?.find(mainOutputFile => mainOutputFile.path === outputFile.path)?.contents ??
      (await readFile(outputFile.path));

    if (!isEqual(mainContents, outputFile.contents)) {
      return outputFile.path;
    }
  }

  return undefined;
}

function getOutputPaths(
  workingDirAbs: string,
  outputs: Metafile["outputs"],
  entryPoints: Set<string>
) {
  const outputEntries = Object.entries(outputs);
  const entryPointsArray = Array.from(entryPoints);

  return new Map(
    entryPointsArray.map(entryPoint => {
      const entryPointAbs = resolve(workingDirAbs, entryPoint);
      const outputEntry = outputEntries.find(
        ([, output]) =>
          output.entryPoint !== undefined &&
          resolve(workingDirAbs, output.entryPoint) === entryPointAbs
      );

      if (!outputEntry) {
        throw new Error(`metafile output with entryPoint="${entryPoint}" is missing`);
      }

      const [mainOutputPathRel, { cssBundle: cssBundleOutputPathRel }] = outputEntry;

      return [
        entryPoint,
        {
          main: resolve(workingDirAbs, mainOutputPathRel),
          cssBundle: cssBundleOutputPathRel
            ? resolve(workingDirAbs, cssBundleOutputPathRel)
            : undefined,
        },
      ];
    })
  );
}

async function runBuild(buildFn: BuildFn, buildOptions: BuildOptions & { entryPoints: string[] }) {
  if (buildOptions.entryPoints.length === 0) {
    return EMPTY_BUILD_RESULT;
  }

  const {
    metafile: { inputs, outputs },
    outputFiles,
  } = await buildFn({
    ...buildOptions,
    metafile: true,
    // Build without writing so we can, without re-reading from disk:
    // 1. Check for output file collisions (in `runSubBuild`)
    // 2. Generate integrity hashes (in integrity.ts -> `getIntegrity`)
    // 3. Write only if the whole build succeeds (in index.ts -> `onEnd`)
    write: false,
    platform: "browser",
  });

  return { outputFiles, inputs, outputs };
}

export async function runSubBuild(
  buildFn: BuildFn,
  buildOptions: BuildOptions,
  subresourceNames: string | undefined,
  input: SubBuildInput
): Promise<SubBuildResult> {
  const buildAnyWithEsm = input.esm.size > 0;

  const [esmBuildResult, iifeBuildResult] = await Promise.all([
    runBuild(buildFn, {
      ...buildOptions,
      entryPoints: [...input.esm, ...(buildAnyWithEsm ? input.any : [])],
      entryNames: subresourceNames,
      format: "esm",
    }),
    runBuild(buildFn, {
      ...buildOptions,
      entryPoints: [...input.iife, ...(buildAnyWithEsm ? [] : input.any)],
      entryNames: subresourceNames,
      format: "iife",
      splitting: false,
    }),
  ]);

  if (iifeBuildResult.outputFiles.length !== 0) {
    // If we ran two builds it's possible that the second would overwrite an output file of the
    // first with different contents. This replicates the check that esbuild does for a single build
    // across the two builds
    esmBuildResult.outputFiles.forEach(esmOutputFile => {
      if (
        iifeBuildResult.outputFiles.some(
          iifeOutputFile =>
            iifeOutputFile.path === esmOutputFile.path &&
            !isEqual(iifeOutputFile.contents, esmOutputFile.contents)
        )
      ) {
        const pathRel = relative(getWorkingDirAbs(buildOptions), esmOutputFile.path);
        throw new Error(
          `Two output files share the same path but have different contents: ${pathRel}`
        );
      }
    });
  }

  const workingDirAbs = getWorkingDirAbs(buildOptions);
  const outputFiles = [...esmBuildResult.outputFiles, ...iifeBuildResult.outputFiles];

  const anyBuildResult = buildAnyWithEsm ? esmBuildResult : iifeBuildResult;

  return {
    outputPathsAbs: {
      esm: getOutputPaths(workingDirAbs, esmBuildResult.outputs, input.esm),
      iife: getOutputPaths(workingDirAbs, iifeBuildResult.outputs, input.iife),
      any: getOutputPaths(workingDirAbs, anyBuildResult.outputs, input.any),
    },
    outputFiles,
    inputs: { ...esmBuildResult.inputs, ...iifeBuildResult.inputs },
    outputs: { ...esmBuildResult.outputs, ...iifeBuildResult.outputs },
  };
}
