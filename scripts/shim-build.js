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

// Debug aids ([probe], [texprobe], [render], [dtex], [fs] log lines) are ON
// for local development by default.  Pass --release (or set EVOL_DEBUG=0) to
// build the shim with them compiled out for distribution.
function releaseMode() {
  if (process.argv.indexOf("--release") !== -1) return true;
  var ev = process.env.EVOL_DEBUG;
  return ev === "0" || ev === "false";
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const appShim = await buildAppShim();
  const debug = !releaseMode();

  const template = fs.readFileSync(TEMPLATE, "utf8");
  if (template.indexOf("__SHIM_APP_BUNDLE__") === -1) {
    throw new Error("preboot template missing __SHIM_APP_BUNDLE__ token");
  }
  if (template.indexOf("__EVOL_DEBUG__") === -1) {
    throw new Error("preboot template missing __EVOL_DEBUG__ token");
  }
  if (template.indexOf("__EVOL_APP_VERSION__") === -1) {
    throw new Error("preboot template missing __EVOL_APP_VERSION__ token");
  }

  // App version comes from package.json (single source of truth); the shim
  // carries it so getVersion() needs no fetch of a possibly-missing file.
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

  // Substitute the debug flag (0/1 literal) first, then the app version, then
  // inject the esbuild bundle as a JSON string literal.  The
  // __SHIM_APP_BUNDLE__ token appears in both the file's doc comment and at
  // the injection site, so replace all.
  let preboot = template.split("__EVOL_DEBUG__").join(debug ? "1" : "0");
  preboot = preboot.split("__EVOL_APP_VERSION__").join(JSON.stringify(pkg.version || "?"));
  preboot = preboot.split("__SHIM_APP_BUNDLE__").join(JSON.stringify(appShim));

  // Sanity check: the generated preboot must not still contain the tokens, and
  // must be valid enough to pass a quick syntax check with node --check later.
  if (preboot.indexOf("__SHIM_APP_BUNDLE__") !== -1 ||
      preboot.indexOf("__EVOL_DEBUG__") !== -1 ||
      preboot.indexOf("__EVOL_APP_VERSION__") !== -1) {
    throw new Error("failed to substitute tokens into preboot template");
  }

  fs.writeFileSync(path.join(OUT_DIR, "app-shim.js"), appShim);
  fs.writeFileSync(path.join(OUT_DIR, "preboot.js"), preboot);

  console.log("[shim-build] wrote (" + (debug ? "debug aids ON" : "debug aids OFF") + "):");
  console.log("  " + path.join(OUT_DIR, "app-shim.js") + " (" + (appShim.length / 1024).toFixed(0) + " KB)");
  console.log("  " + path.join(OUT_DIR, "preboot.js") + " (" + (preboot.length / 1024).toFixed(0) + " KB)");
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
