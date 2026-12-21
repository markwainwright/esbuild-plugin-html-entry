import { suite } from "node:test";

import * as esbuild from "esbuild";

import { testBuild } from "./helpers/test-build.ts";

suite("extensions", () => {
  testBuild("htm", { entryPoints: ["test/input/pages/simple.htm"] });
  testBuild("mixed", {
    entryPoints: ["test/input/pages/simple.html", "test/input/pages/simple.htm"],
  });

  const [, minor = 0, patch = 0] = esbuild.version.split(".").map(Number);

  testBuild(
    "uppercase",
    { entryPoints: ["test/input/pages/uppercase.HTML"] },
    {},
    1,
    minor < 25 || (minor === 25 && patch < 2) ? { skip: true } : {}
  );
});
