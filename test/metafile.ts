import { suite, test, type TestContext } from "node:test";

import * as esbuild from "esbuild";

import { esbuildPluginHtmlEntry } from "../src/index.ts";
import { testBuild } from "./helpers/test-build.ts";

suite("metafile", () => {
  testBuild("disabled", { entryPoints: ["test/input/pages/simple.html"], metafile: false });

  test("options object", async (testContext: TestContext) => {
    const buildOptions: esbuild.BuildOptions = {
      entryPoints: ["test/input/pages/simple.html"],
      outdir: "test/output/actual/metafile/options-object",
      write: false,
      plugins: [esbuildPluginHtmlEntry()],
    };

    await esbuild.build(buildOptions);

    testContext.assert.strictEqual("metafile" in buildOptions, false);
  });
});
