#!/usr/bin/env node
/**
 * shim-check.js
 *
 * Boot-harness validation for the eduAnat2 require shim (Tauri port).
 *
 * It evaluates source/resource/eduAnat2/browser-shim/preboot.js inside jsdom
 * and asserts the globals that the compiled qooxdoo bundle depends on:
 *   - the app-shim's npm registry is merged (xss, heap, kdt, numeric, jstat,
 *     d3, billboard.js, operative, xterm, ace, ...)
 *   - node builtins: crypto SHA-1, path.basename, util.promisify, fs
 *   - electron / @electron/remote stubs resolve without Node
 *   - desk-base keeps throwing MODULE_NOT_FOUND (graceful fallback)
 *
 * Usage: node scripts/shim-check.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const JSDOM = require("jsdom").JSDOM;

const ROOT = path.resolve(__dirname, "..");
const PREBOOT = path.join(ROOT, "source", "resource", "eduAnat2", "browser-shim", "preboot.js");

function fail(msg) {
  console.error("FAIL " + msg);
  process.exitCode = 1;
}
function ok(msg) {
  console.log("ok   " + msg);
}

async function main() {
  const prebootSrc = fs.readFileSync(PREBOOT, "utf8");

  const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
    url: "evol://localhost/index.html",
    pretendToBeVisual: true,
    runScripts: "outside-only"
  });
  const win = dom.window;

  // Mock the Tauri IPC bridge so the electron stub's invoke paths can be asserted.
  const invoked = [];
  win.__TAURI__ = {
    core: {
      invoke: (cmd, args) => {
        invoked.push([cmd, args || {}]);
        return Promise.resolve(null);
      }
    }
  };

  // Wrap XHR.open *before* preboot runs: preboot's URL-rewrite patch wraps this
  // recorder, so it observes the post-rewrite URL and still delegates to jsdom.
  const captured = [];
  const origOpen = win.XMLHttpRequest.prototype.open;
  win.XMLHttpRequest.prototype.open = function (method, url) {
    captured.push(String(url));
    return origOpen.apply(this, arguments);
  };

  // jsdom >= 21 exposes window.crypto; keep the option open either way.
  win.eval(prebootSrc);
  const requireFn = win.require;
  if (typeof requireFn !== "function") {
    fail("window.require was not installed");
    return;
  }
  ok("window.require installed");

  const mods = win.__eduAnat2Shim && win.__eduAnat2Shim.modules;
  if (!mods) {
    fail("no __eduAnat2Shim registry metadata");
    return;
  }
  ok("registry metadata present with " + mods.length + " modules");

  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  if (!win.evolAppVersion) {
    fail("shim did not stamp evolAppVersion");
  } else if (win.evolAppVersion !== pkgVersion) {
    fail("shim evolAppVersion " + win.evolAppVersion + " != package.json " + pkgVersion);
  } else {
    ok("shim evolAppVersion equals package.json (" + pkgVersion + ")");
  }

  const expect = [
    "xss", "heap", "kdt", "numeric", "jstat", "d3", "billboard.js",
    "operative", "@xterm/xterm", "@xterm/addon-fit",
    "ace-builds/src-noconflict/ace"
  ];
  for (const m of expect) {
    if (mods.indexOf(m) === -1) {
      fail("registry missing expected module '" + m + "'");
    } else {
      ok("registry has '" + m + "'");
    }
  }

  // npm module smoke tests
  if (typeof requireFn("xss") !== "function") fail("xss is not a function");
  else ok("xss works");
  if (!requireFn("heap") || typeof requireFn("heap") !== "function") fail("heap missing");
  else ok("heap works");
  if (!requireFn("kdt") || typeof requireFn("kdt").createKdTree !== "function") fail("kdt.createKdTree missing");
  else ok("kdt.createKdTree present");
  if (!requireFn("numeric") || typeof requireFn("numeric").add !== "function") fail("numeric missing");
  else ok("numeric works");
  if (!requireFn("jstat") || typeof requireFn("jstat").mean !== "function") fail("jstat missing");
  else ok("jstat works");
  if (!requireFn("d3") || typeof requireFn("d3").select !== "function") fail("d3 missing");
  else ok("d3 works");
  const bb = requireFn("billboard.js");
  const bbGen = bb && (bb.bb && bb.bb.generate || bb.default && bb.default.generate);
  if (!bbGen || typeof bbGen !== "function") fail("billboard.js missing (bb.generate)");
  else ok("billboard.js works (bb.generate)");
  const operative = requireFn("operative");
  if (typeof operative !== "function" || typeof operative.pool !== "function" ||
      typeof operative.setBaseURL !== "function") {
    fail("operative missing (want function with pool/setBaseURL)");
  } else ok("operative works (pool/setBaseURL)");
  const xterm = requireFn("@xterm/xterm");
  if (!xterm || typeof xterm.Terminal !== "function") fail("@xterm/xterm missing");
  else ok("@xterm/xterm works");
  const fit = requireFn("@xterm/addon-fit");
  if (!fit || typeof fit.FitAddon !== "function") fail("@xterm/addon-fit missing");
  else ok("@xterm/addon-fit works");
  const ace = requireFn("ace-builds/src-noconflict/ace");
  if (!ace || !ace.edit) fail("ace-builds missing");
  else ok("ace-builds works");
  if (!win.ace || !win.ace.edit) fail("global window.ace not defined by ace-builds");
  else ok("window.ace defined by ace-builds");
  const aceJs = requireFn("ace-builds/src-noconflict/mode-javascript");
  if (!aceJs || typeof aceJs.Mode !== "function") fail("ace mode-javascript missing");
  else ok("ace mode-javascript works");

  // builtins
  const nodeSha1 = crypto.createHash("sha1").update("abc").digest("hex");
  const shimSha1 = requireFn("crypto").createHash("SHA1").update("abc").digest("hex");
  if (nodeSha1 !== shimSha1) fail("crypto SHA1 mismatch: " + shimSha1 + " != " + nodeSha1);
  else ok("crypto SHA1 matches node (" + shimSha1 + ")");

  const shimSha1raw = requireFn("crypto").createHash("sha1").update("abc").digest();
  if (shimSha1raw.length !== 20) fail("crypto SHA1 raw digest wrong length");
  else ok("crypto SHA1 raw digest length 20");

  if (requireFn("path").basename("/a/b/volume.vtk") !== "volume.vtk") fail("path.basename");
  else ok("path.basename works");
  if (requireFn("path").basename("/a/b/c.ws.vtk", ".ws.vtk") !== "c") fail("path.basename(ext)");
  else ok("path.basename(ext) works");
  if (requireFn("path").sep !== "/") fail("path.sep");
  else ok("path.sep = '/'");

  const util = requireFn("util");
  if (typeof util.promisify !== "function") fail("util.promisify missing");
  else {
    const p = util.promisify(function (a, cb) { cb(null, a * 2); });
    const v = await p(21);
    if (v !== 42) fail("util.promisify returned " + v);
    else ok("util.promisify works");
  }

  const events = requireFn("events");
  if (typeof events !== "function") fail("events is not a constructor");
  else {
    const e = new events();
    let got = null;
    e.on("x", (n) => { got = n; });
    e.emit("x", 7);
    if (got !== 7) fail("EventEmitter failed");
    else ok("events EventEmitter works");
  }

  // electron stubs
  const electron = requireFn("electron");
  if (!electron.ipcRenderer || typeof electron.ipcRenderer.send !== "function") fail("electron stub missing");
  else ok("electron.ipcRenderer stub present");
  invoked.length = 0;
  electron.ipcRenderer.send("qx-ready");
  if (!invoked.some((c) => c[0] === "qx_ready")) fail("qx-ready did not reach __TAURI__.core.invoke");
  else ok("qx-ready reaches __TAURI__.core.invoke");

  // fs stub presence + ENOENT fallback
  const fsMod = requireFn("fs");
  if (typeof fsMod.readFileSync !== "function" || typeof fsMod.existsSync !== "function") {
    fail("fs.readFileSync/existsSync missing");
  } else ok("fs.readFileSync/existsSync present");
  if (fsMod.existsSync("/no/such/volume.vtk") !== false) fail("fs.existsSync should return false for missing files");
  else ok("fs.existsSync returns false for missing files");
  const remote = requireFn("@electron/remote");
  if (!remote.dialog || typeof remote.dialog.showOpenDialog !== "function") fail("@electron/remote dialog missing");
  else ok("@electron/remote dialog stub present");
  if (typeof remote.getCurrentWebContents !== "function" || typeof remote.getCurrentWebContents().capturePage !== "function") {
    fail("@electron/remote capturePage missing");
  } else {
    ok("@electron/remote capturePage stub present");
  }

  // desk-base must still throw (graceful fallback path)
  let threw = false;
  try { requireFn("desk-base"); } catch (e) { threw = e && e.code === "MODULE_NOT_FOUND"; }
  if (!threw) fail("desk-base should have thrown MODULE_NOT_FOUND");
  else ok("desk-base throws MODULE_NOT_FOUND");

  // unknown modules throw
  threw = false;
  try { requireFn("does-not-exist-xyz"); } catch (e) { threw = e && e.code === "MODULE_NOT_FOUND"; }
  if (!threw) fail("unknown module should throw MODULE_NOT_FOUND");
  else ok("unknown module throws MODULE_NOT_FOUND");

  // XHR URL rewrite: absolute path / file:// must become evol://, while
  // relative URLs (bundled resources) and full URLs stay untouched.
  captured.length = 0; // forget the entries recorded during the fs tests
  const xhr = new win.XMLHttpRequest();
  xhr.open("GET", "/data/meshes/brain.stl", true);
  xhr.open("GET", "file:///C:/data/vol.nii.gz", true);
  xhr.open("GET", "resource/eduAnat2/buildDate.txt", true);
  xhr.open("GET", "https://example.org/data.json", true);
  const exp1 = "evol://localhost/read?path=%2Fdata%2Fmeshes%2Fbrain.stl";
  const exp2 = "evol://localhost/read?path=C%3A%2Fdata%2Fvol.nii.gz";
  if (captured[0] !== exp1) fail("XHR absolute path rewrite: got " + captured[0]);
  else ok("XHR absolute path rewrite works");
  if (captured[1] !== exp2) fail("XHR file:// rewrite: got " + captured[1]);
  else ok("XHR file:// rewrite works");
  if (captured[2] !== "resource/eduAnat2/buildDate.txt") fail("XHR relative URL must pass through: got " + captured[2]);
  else ok("XHR relative URL passes through");
  if (captured[3] !== "https://example.org/data.json") fail("XHR https URL must pass through: got " + captured[3]);
  else ok("XHR https URL passes through");

  // Error serialization in console forwarding must preserve message/stack (not "{}").
  invoked.length = 0;
  win.console.warn(new win.Error("test-boom"));
  const logCall = invoked.find((c) => c[0] === "log_console" && c[1] && c[1].level === "warn");
  if (!logCall || !String(logCall[1].message).includes("test-boom")) {
    fail("console.warn(Error) did not preserve error message: " + JSON.stringify(logCall));
  } else {
    ok("console.warn(Error) forwards message/stack");
  }

  console.log("done");
  win.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
