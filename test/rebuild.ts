import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test, type TestContext } from "node:test";

import * as esbuild from "esbuild";

import { esbuildPluginHtmlEntry } from "../src/index.ts";

suite("rebuild", () => {
  test("removed script", async (testContext: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), "esbuild-plugin-html-entry-"));
    testContext.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "page.html"), '<script src="./script.js"></script>');
    await writeFile(join(dir, "script.js"), "");

    const context = await esbuild.context({
      entryPoints: [join(dir, "page.html")],
      outdir: join(dir, "out"),
      logLevel: "silent",
      plugins: [esbuildPluginHtmlEntry()],
    });
    testContext.after(() => context.dispose());

    await context.rebuild();
    await writeFile(join(dir, "page.html"), "");
    await context.rebuild();

    testContext.assert.deepStrictEqual(await readdir(join(dir, "out")), ["page.html"]);
  });

  test("removed script, entry point", async (testContext: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), "esbuild-plugin-html-entry-"));
    testContext.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "page.html"), '<script src="./script.js"></script>');
    await writeFile(join(dir, "script.js"), "");

    const context = await esbuild.context({
      entryPoints: [join(dir, "page.html"), join(dir, "script.js")],
      outdir: join(dir, "out"),
      assetNames: "[name]",
      bundle: true,
      logLevel: "silent",
      plugins: [esbuildPluginHtmlEntry()],
    });
    testContext.after(() => context.dispose());

    await context.rebuild();
    await writeFile(join(dir, "page.html"), "");
    await context.rebuild();

    testContext.assert.deepStrictEqual((await readdir(join(dir, "out"))).sort(), [
      "page.html",
      "script.js",
    ]);
  });

  const [, minor = 0] = esbuild.version.split(".").map(Number);

  test("failure", { skip: minor < 25 }, async (testContext: TestContext) => {
    const dir = await mkdtemp(join(tmpdir(), "esbuild-plugin-html-entry-"));
    testContext.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "page.html"), '<script src="./script.js"></script>');
    await writeFile(join(dir, "script.js"), "");

    const context = await esbuild.context({
      entryPoints: [join(dir, "page.html")],
      outdir: join(dir, "out"),
      logLevel: "silent",
      plugins: [esbuildPluginHtmlEntry()],
    });
    testContext.after(() => context.dispose());

    await context.rebuild();
    await writeFile(join(dir, "script.js"), "syntax error");
    await testContext.assert.rejects(context.rebuild());

    testContext.assert.deepStrictEqual(await readdir(join(dir, "out")), []);
  });
});
