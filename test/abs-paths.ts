import { suite } from "node:test";

import * as esbuild from "esbuild";

import { testBuild } from "./helpers/test-build.ts";

suite("abs paths", () => {
  const [, minor = 0, patch = 0] = esbuild.version.split(".").map(Number);

  testBuild(
    "metafile",
    { entryPoints: ["test/input/pages/simple.html"], absPaths: ["metafile"] },
    {},
    1,
    minor < 25 || (minor === 25 && patch < 7) ? { skip: true } : {}
  );
});
