#!/usr/bin/env node
/**
 * shim-build.js
 *
 * Builds the eduAnat2 "require" shim for the Tauri port.
 *
 * The compiled qooxdoo bundle (compiled/dist/eduAnat2/index.js) keeps real
 * `require("...")` calls in its application code.  In the Electron renderer
 * they were resolved by Node.  In Tauri there is no Node, so this script
 * produces two files under source/resource/eduAnat2/browser-shim/:
 *
 *   app-shim.js : esbuild bundle of every npm module that can escape to the
 *                 global window.require at runtime (see shim-glue.cjs).  Node
 *                 builtins are kept external so the preboot host provides them.
 *
 *   preboot.js  : the shim host (window.require, node builtins, electron /
 *                 @electron/remote stubs, desk-base throw, evol:// XHR rewrite,
 *                 synchronous fs.readFileSync, capturePage()).  It embeds
 *                 app-shim.js and evaluates it with the shim require, then
 *                 merges its module registry.  Generated from
 *                 scripts/shim-preboot.tpl.js.
 *
 * The boot template (source/boot/index.html) loads preboot.js before index.js.
 */
"use strict";

const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const GLUE = path.join(ROOT, "scripts", "shim-glue.cjs");
const TEMPLATE = path.join(ROOT, "scripts", "shim-preboot.tpl.js");
const OUT_DIR = path.join(ROOT, "source", "resource", "eduAnat2", "browser-shim");

const EXTERNALS = [
  "crypto", "util", "events", "path", "fs", "process", "buffer",
  "child_process", "os", "net", "tls", "stream", "http", "https", "url",
  "zlib", "querystring", "string_decoder", "assert", "constants", "dns",
  "domain", "module", "punycode", "readline", "repl", "tty", "v8", "vm",
  "worker_threads", "perf_hooks", "async_hooks", "path-browserify"
];

async function buildAppShim() {
  const result = await esbuild.build({
    entryPoints: [GLUE],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
    target: ["es2018"],
    minify: true,
    sourcemap: false,
    external: EXTERNALS,
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
    absWorkingDir: ROOT
  });
  return result.outputFiles[0].text;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const appShim = await buildAppShim();

  const template = fs.readFileSync(TEMPLATE, "utf8");
  if (template.indexOf("__SHIM_APP_BUNDLE__") === -1) {
    throw new Error("preboot template missing __SHIM_APP_BUNDLE__ token");
  }
  // Inject the esbuild bundle as a JSON string literal.  The token appears in
  // both the file's doc comment and at the injection site, so replace all.
  const preboot = template.split("__SHIM_APP_BUNDLE__").join(JSON.stringify(appShim));

  // Sanity check: the generated preboot must not still contain the token, and
  // must be valid enough to pass a quick syntax check with node --check later.
  if (preboot.indexOf("__SHIM_APP_BUNDLE__") !== -1) {
    throw new Error("failed to inject app-shim bundle into preboot template");
  }

  fs.writeFileSync(path.join(OUT_DIR, "app-shim.js"), appShim);
  fs.writeFileSync(path.join(OUT_DIR, "preboot.js"), preboot);

  console.log("[shim-build] wrote:");
  console.log("  " + path.join(OUT_DIR, "app-shim.js") + " (" + (appShim.length / 1024).toFixed(0) + " KB)");
  console.log("  " + path.join(OUT_DIR, "preboot.js") + " (" + (preboot.length / 1024).toFixed(0) + " KB)");
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
