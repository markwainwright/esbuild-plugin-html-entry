import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test, type TestContext } from "node:test";

import * as esbuild from "esbuild";

import { esbuildPluginHtmlEntry } from "../src/index.ts";
import { testBuildError } from "./helpers/test-build.ts";

suite("build failure", () => {
  testBuildError("build", /Could not resolve "test\/input\/scripts\/missing\.js"/, {
    entryPoints: ["test/input/pages/simple.html", "test/input/scripts/missing.js"],
  });

  test("rebuild", async (testContext: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), "esbuild-plugin-html-entry-"));
    testContext.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "page.html"), '<script src="./script.js"></script>');
    await writeFile(join(dir, "script.js"), "syntax error");

    const context = await esbuild.context({
      entryPoints: [join(dir, "page.html")],
      outdir: join(dir, "out"),
      logLevel: "silent",
      plugins: [esbuildPluginHtmlEntry()],
    });
    testContext.after(() => context.dispose());

    await testContext.assert.rejects(context.rebuild());
    await writeFile(join(dir, "script.js"), "");
    await testContext.assert.doesNotReject(context.rebuild());
  });
});
