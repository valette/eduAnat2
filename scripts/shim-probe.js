#!/usr/bin/env node
/* Diagnostic: evaluate each shim-glue module individually in jsdom to find
 * any that throw at load time (browser-global dependencies). */
"use strict";
const esbuild = require("esbuild");
const { JSDOM } = require("jsdom");

const MODULES = [
  "xss", "heap", "kdt", "numeric", "jstat", "d3", "billboard.js", "operative",
  "@xterm/xterm", "@xterm/addon-fit",
  "ace-builds/src-noconflict/ace",
  "ace-builds/src-noconflict/mode-c_cpp",
  "ace-builds/src-noconflict/mode-html",
  "ace-builds/src-noconflict/mode-javascript",
  "ace-builds/src-noconflict/mode-json",
  "ace-builds/src-noconflict/mode-python",
  "ace-builds/src-noconflict/theme-eclipse",
  "ace-builds/src-noconflict/ext-searchbox",
  "ace-builds/src-noconflict/ext-language_tools"
];

const EXTERNALS = [
  "crypto", "util", "events", "path", "fs", "process", "buffer",
  "child_process", "os", "net", "tls", "stream", "http", "https", "url",
  "zlib", "querystring", "string_decoder", "assert", "constants", "dns",
  "domain", "module", "punycode", "readline", "repl", "tty", "v8", "vm",
  "worker_threads", "perf_hooks", "async_hooks", "path-browserify"
];

(async () => {
  for (const id of MODULES) {
    try {
      const entry = `module.exports = require(${JSON.stringify(id)});`;
      const res = await esbuild.build({
        stdin: { contents: entry, resolveDir: process.cwd(), sourcefile: "probe.js" },
        bundle: true,
        write: false,
        format: "cjs",
        platform: "browser",
        target: ["es2018"],
        minify: false,
        external: EXTERNALS,
        logLevel: "silent"
      });
      const code = res.outputFiles[0].text;
      const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
        url: "evol://localhost/index.html",
        pretendToBeVisual: true,
        runScripts: "outside-only"
      });
      try {
        dom.window.eval(`window.__probe = {}; (function(req){ var m={exports:{}}; new Function("require","module","exports", ${JSON.stringify(code)}) (req, m, m.exports); window.__probe.out = m.exports; })(function(reqId){ throw new Error("unexpected require(" + reqId + ")"); }); window.__probe;`);
        let out = dom.window.__probe && dom.window.__probe.out;
        if (out === undefined) out = "undefined";
        console.log("ok   " + id + " -> " + typeof out);
      } catch (e) {
        console.log("FAIL " + id + " -> " + (e && e.stack ? e.stack.split("\n")[0] : e));
      } finally {
        dom.window.close();
      }
    } catch (e) {
      console.log("BUILD-FAIL " + id + " -> " + (e && e.message ? e.message : e));
    }
  }
})();
