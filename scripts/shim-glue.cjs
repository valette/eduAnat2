// This file is the esbuild entry point for the eduAnat2 require shim.
//
// The compiled qooxdoo bundle inlines most npm dependencies under its own
// browserify-style module registry (three + jsm loaders + desk-ui source/ext
// files, lodash, async, chalk, bowser, chroma-js, random-js, socket.io-client,
// crypto, util, events, path, ...).  Only the modules listed below genuinely
// escape to the *global* window.require at runtime; they must therefore be
// bundled here and exposed through the shim registry.
//
// Each assignment <REG["id"] = require("id")> is a static literal so esbuild
// bundles the target module inline.  If any transitive dependency still needs
// node builtins (crypto, util, events, path, fs, process, ...) they are kept as
// externals: esbuild leaves `require("crypto")`-style calls in place and the
// preboot shim host provides them, guaranteeing a single shared instance.

var REG = {};
exports.REG = REG;

REG["xss"] = require("xss");
REG["heap"] = require("heap");
REG["kdt"] = require("kdt");
REG["numeric"] = require("numeric");
REG["jstat"] = require("jstat");
REG["d3"] = require("d3");
REG["billboard.js"] = require("billboard.js");
REG["operative"] = require("operative");
REG["@xterm/xterm"] = require("@xterm/xterm");
REG["@xterm/addon-fit"] = require("@xterm/addon-fit");
REG["ace-builds/src-noconflict/ace"] = require("ace-builds/src-noconflict/ace");
REG["ace-builds/src-noconflict/mode-c_cpp"] = require("ace-builds/src-noconflict/mode-c_cpp");
REG["ace-builds/src-noconflict/mode-html"] = require("ace-builds/src-noconflict/mode-html");
REG["ace-builds/src-noconflict/mode-javascript"] = require("ace-builds/src-noconflict/mode-javascript");
REG["ace-builds/src-noconflict/mode-json"] = require("ace-builds/src-noconflict/mode-json");
REG["ace-builds/src-noconflict/mode-python"] = require("ace-builds/src-noconflict/mode-python");
REG["ace-builds/src-noconflict/theme-eclipse"] = require("ace-builds/src-noconflict/theme-eclipse");
REG["ace-builds/src-noconflict/ext-searchbox"] = require("ace-builds/src-noconflict/ext-searchbox");
REG["ace-builds/src-noconflict/ext-language_tools"] = require("ace-builds/src-noconflict/ext-language_tools");
REG["html-to-image"] = require("html-to-image");
