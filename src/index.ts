import { readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

import type { BuildOptions, Message, Metafile, Plugin } from "esbuild";
import { minify, type Options as MinifyOptions } from "html-minifier-terser";

import { createDeferred, type Deferred } from "./deferred.ts";
import { findElements, getHref, getHtml, insertLinkElement, setAttributes } from "./dom.ts";
import { getIntegrity } from "./integrity.ts";
import { NAMESPACE } from "./namespace.ts";
import { getRelativePosixPath } from "./posix-path.ts";
import { getPublicPath, getPublicPathContext } from "./public-paths.ts";
import { augmentMetafile, augmentOutputFiles, type HtmlEntryPointMetadata } from "./results.ts";
import {
  findOutputFileCollision,
  runSubBuild,
  type BuildFn,
  type SubBuildInput,
  type SubBuildResult,
} from "./sub-build.ts";
import { timeout } from "./timeout.ts";
import { getWorkingDirAbs } from "./working-dir.ts";

const KIND = "import-statement";
const FILTER = /\.html?$/i;

export interface EsbuildPluginHtmlEntryOptions {
  readonly subresourceNames?: string;
  readonly integrity?: string;
  readonly minifyOptions?: MinifyOptions;
  readonly banner?: string;
  readonly footer?: string;
  readonly __buildFn?: BuildFn;
}

/**
 * Creates state object for the lifecycle of a single build (multiple HTML files). A new object
 * should be created at the start of each build
 */
function createBuildState(): {
  readonly htmlEntryPointPaths: Set<string>;
  readonly subBuildInput: SubBuildInput;
  readonly deferredHtmlEntryPointsLoaded: Deferred<void>;
  readonly deferredSubBuildResult: Deferred<SubBuildResult>;
  readonly htmlEntryPointMetadata: HtmlEntryPointMetadata;
} {
  return {
    htmlEntryPointPaths: new Set(),
    subBuildInput: { esm: new Set(), iife: new Set(), any: new Set() },
    deferredHtmlEntryPointsLoaded: createDeferred(),
    deferredSubBuildResult: createDeferred(),
    htmlEntryPointMetadata: new Map(),
  };
}

/** Creates state object for the lifecycle of a single `onLoad` call (single HTML file) */
function createLoadState(): {
  readonly errors: Message[];
  readonly warnings: Message[];
  readonly imports: Metafile["inputs"][string]["imports"];
} {
  return {
    errors: [],
    warnings: [],
    imports: [],
  };
}

async function read(pathAbs: string): Promise<[string, number]> {
  const buffer = await readFile(pathAbs);
  return [buffer.toString("utf-8"), buffer.byteLength];
}

async function deleteFiles(pathsAbs: Iterable<string>) {
  await Promise.all(Array.from(pathsAbs, pathAbs => rm(pathAbs, { force: true })));
}

async function buildOutputHtml(
  buildOptions: BuildOptions,
  pluginOptions: EsbuildPluginHtmlEntryOptions,
  html: string
) {
  let outputHtml;

  if (buildOptions.minify) {
    outputHtml = await minify(html, {
      maxLineLength: buildOptions.lineLimit ?? undefined,
      ...(pluginOptions.minifyOptions ?? { collapseWhitespace: true }),
    });
  } else if (buildOptions.lineLimit) {
    outputHtml = await minify(html, { maxLineLength: buildOptions.lineLimit });
  } else {
    outputHtml = html;
  }

  if (pluginOptions.banner) {
    outputHtml = `${pluginOptions.banner}\n${outputHtml}`;
  }

  if (pluginOptions.footer) {
    outputHtml = `${outputHtml}\n${pluginOptions.footer}`;
  }

  return outputHtml;
}

export function esbuildPluginHtmlEntry(pluginOptions: EsbuildPluginHtmlEntryOptions = {}): Plugin {
  return {
    name: NAMESPACE,

    setup(build) {
      const buildOptions = build.initialOptions;
      if (!buildOptions.outdir) {
        throw new Error("Must provide outdir");
      }
      const workingDirAbs = getWorkingDirAbs(buildOptions);
      const buildFn = pluginOptions.__buildFn ?? build.esbuild.build;
      const hasAbsoluteMetafilePaths =
        // `in` check is for esbuild < 0.25.7 types, which lack `absPaths`
        "absPaths" in buildOptions &&
        Array.isArray(buildOptions.absPaths) &&
        buildOptions.absPaths.includes("metafile");

      function getMetafilePath(pathAbs: string) {
        return hasAbsoluteMetafilePaths ? pathAbs : getRelativePosixPath(workingDirAbs, pathAbs);
      }

      const [esbuildMajor = 0, esbuildMinor = 0] = build.esbuild.version.split(".").map(Number);
      // esbuild >= 0.25.0 deletes all of its output files when a rebuild fails
      const isOutputDeletedOnFailure = esbuildMajor > 0 || esbuildMinor >= 25;
      let writtenOutputPathsAbs = new Set<string>();
      const requestedMetafile = buildOptions.metafile;
      const isMetafileRequested = requestedMetafile === true;
      // onEnd needs the main build's output paths
      buildOptions.metafile = true;

      let buildState = createBuildState();

      build.onStart(() => {
        // esbuild has read the options by now, so restore the caller's options object
        if (requestedMetafile === undefined) {
          delete buildOptions.metafile;
        } else {
          buildOptions.metafile = requestedMetafile;
        }

        buildState = createBuildState();
      });

      build.onResolve({ filter: FILTER }, async ({ path, ...args }) => {
        if (args.kind !== "entry-point" || args.namespace === NAMESPACE) {
          return;
        }

        const resolveResult = await build.resolve(path, { ...args, namespace: NAMESPACE });

        if (resolveResult.errors.length > 0 || resolveResult.external) {
          // esbuild reports its own error for entry points that can't be loaded
          return;
        }

        buildState.htmlEntryPointPaths.add(resolveResult.path);

        return {
          ...resolveResult,
          // This path is visible in the metafile, so match the format of esbuild's own paths
          path: getMetafilePath(resolveResult.path),
          namespace: NAMESPACE,
        };
      });

      build.onLoad({ namespace: NAMESPACE, filter: FILTER }, async args => {
        const { errors, warnings, imports } = createLoadState();
        const {
          htmlEntryPointPaths,
          subBuildInput,
          deferredHtmlEntryPointsLoaded,
          deferredSubBuildResult,
          htmlEntryPointMetadata,
        } = buildState;

        const htmlPath = args.path;
        const htmlPathAbs = resolve(workingDirAbs, htmlPath);
        const htmlDirAbs = dirname(htmlPathAbs);
        const [htmlContentString, htmlContentBytes] = await read(htmlPathAbs);

        const [$, elements] = findElements(htmlContentString, buildOptions.charset);

        const resolveOptions = {
          kind: KIND,
          importer: htmlPathAbs,
          resolveDir: htmlDirAbs,
        } as const;

        const resolvedElements = (
          await Promise.all(
            elements.map(async element => {
              const href = getHref($, element);
              const resolveResult = await build.resolve(href, resolveOptions);

              warnings.push(...resolveResult.warnings);

              if (resolveResult.errors.length > 0) {
                errors.push(...resolveResult.errors);
                return null;
              }

              return {
                element,
                href,
                hrefPathRel: relative(workingDirAbs, resolveResult.path),
                hrefMetafilePath: getMetafilePath(resolveResult.path),
                isExternal: resolveResult.external,
              };
            })
          )
        ).filter(subresource => subresource !== null);

        resolvedElements.forEach(({ element, href, hrefPathRel, hrefMetafilePath, isExternal }) => {
          imports.push(
            isExternal
              ? { path: href, kind: KIND, external: true }
              : { path: hrefMetafilePath, kind: KIND, original: href }
          );

          if (!isExternal) {
            subBuildInput[element.format].add(hrefPathRel);
          }
        });

        htmlEntryPointMetadata.set(htmlPath, { imports, inputBytes: htmlContentBytes });

        if (htmlEntryPointMetadata.size === htmlEntryPointPaths.size) {
          // This is the last HTML entry point, so trigger the sub-build
          deferredHtmlEntryPointsLoaded.resolve();
          const subresourceNames = pluginOptions.subresourceNames ?? buildOptions.assetNames;
          deferredSubBuildResult.resolve(
            runSubBuild(buildFn, buildOptions, subresourceNames, subBuildInput)
          );
        }

        // Wait for the last HTML entry point to load, then for the sub-build it triggers
        const [subBuildResult, publicPathContext] = await Promise.all([
          timeout(
            5000,
            "Timed out waiting for all HTML entry points",
            deferredHtmlEntryPointsLoaded
          ).then(() => deferredSubBuildResult),
          getPublicPathContext(htmlPathAbs, htmlEntryPointPaths, buildOptions),
        ]);

        resolvedElements.forEach(({ element, hrefPathRel, isExternal }) => {
          if (isExternal) {
            return;
          }

          const { main, cssBundle } =
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            subBuildResult.outputPathsAbs[element.format].get(hrefPathRel)!;

          setAttributes(
            $,
            element,
            getPublicPath(publicPathContext, main),
            getIntegrity(pluginOptions.integrity, main, subBuildResult.outputFiles)
          );

          if (cssBundle) {
            setAttributes(
              $,
              insertLinkElement($, element.element),
              getPublicPath(publicPathContext, cssBundle),
              getIntegrity(pluginOptions.integrity, cssBundle, subBuildResult.outputFiles)
            );
          }
        });

        return {
          contents: await buildOutputHtml(buildOptions, pluginOptions, getHtml($)),
          loader: "copy",
          resolveDir: htmlDirAbs,
          errors,
          warnings,
          watchFiles: Object.keys(subBuildResult.inputs),
        };
      });

      build.onEnd(async result => {
        const { deferredSubBuildResult, htmlEntryPointMetadata } = buildState;
        const mainMetafile = result.metafile;

        if (!isMetafileRequested) {
          delete result.metafile;
        }

        if (result.errors.length > 0) {
          if (isOutputDeletedOnFailure) {
            await deleteFiles(writtenOutputPathsAbs);
            writtenOutputPathsAbs = new Set();
          }

          return;
        }

        if (htmlEntryPointMetadata.size === 0 || mainMetafile === undefined) {
          return;
        }

        const subBuildResult = await deferredSubBuildResult;
        const mainOutputPathsAbs = new Set(
          Object.keys(mainMetafile.outputs).map(path => resolve(workingDirAbs, path))
        );

        const collidingPathAbs = await findOutputFileCollision(
          mainOutputPathsAbs,
          result.outputFiles,
          subBuildResult.outputFiles
        );

        if (collidingPathAbs !== undefined) {
          const pathRel = relative(workingDirAbs, collidingPathAbs);
          return {
            errors: [
              {
                text: `Two output files share the same path but have different contents: ${pathRel}`,
              },
            ],
          };
        }

        if (buildOptions.write !== false) {
          const outputPathsAbs = new Set(
            subBuildResult.outputFiles.map(outputFile => outputFile.path)
          );
          const outputDirsAbs = Array.from(
            new Set(subBuildResult.outputFiles.map(outputFile => dirname(outputFile.path)))
          );

          await Promise.all(
            outputDirsAbs.map(outputDirAbs => mkdir(outputDirAbs, { recursive: true }))
          );
          await Promise.all(
            subBuildResult.outputFiles.map(outputFile =>
              writeFile(outputFile.path, outputFile.contents)
            )
          );
          await deleteFiles(
            Array.from(writtenOutputPathsAbs).filter(
              pathAbs => !outputPathsAbs.has(pathAbs) && !mainOutputPathsAbs.has(pathAbs)
            )
          );

          writtenOutputPathsAbs = outputPathsAbs;
        }

        result.outputFiles = result.outputFiles
          ? augmentOutputFiles(result.outputFiles, subBuildResult)
          : undefined;

        if (isMetafileRequested) {
          result.metafile = augmentMetafile(mainMetafile, htmlEntryPointMetadata, subBuildResult);
        }
      });
    },
  };
}
