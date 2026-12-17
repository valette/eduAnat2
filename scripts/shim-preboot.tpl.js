/*! eduAnat2 require shim for Tauri.
 *  Template file: scripts/shim-build.js replaces the embedded-esbuild-bundle
 *  placeholder token with the JSON-encoded esbuild bundle (app-shim.js) and
 *  writes the result to source/resource/eduAnat2/browser-shim/preboot.js.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------ Tauri IPC */
  function tauriCore() {
    return window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__.core : null;
  }
  function tauriInvoke(cmd, args, ok, ko) {
    try {
      var core = tauriCore();
      if (!core || typeof core.invoke !== "function") {
        if (ko) ko(new Error("__TAURI__.core.invoke unavailable for '" + cmd + "'"));
        return;
      }
      core.invoke(cmd, args || {}).then(ok || function () {}, ko || function () {});
    } catch (e) {
      if (ko) ko(e);
    }
  }

  /* --------------------------------------- console -> shell (debug aid) */
  // WebKitGTK swallows console output, so forward every `console.*` call to
  // the Rust `log_console` command (printed on the shell's stderr).  The
  // native methods are captured through `bind` so the shim's own stubs keep
  // working, and failures are never re-logged (which would recurse).
  (function () {
    var levels = ["log", "info", "warn", "error", "debug", "trace"];
    var native = {};
    var i;
    for (i = 0; i < levels.length; i++) {
      var lv = levels[i];
      if (typeof console !== "undefined" && typeof console[lv] === "function") {
        native[lv] = Function.prototype.bind.call(console[lv], console);
      }
    }
    function stringifyArg(a) {
      if (typeof a === "string") return a;
      if (typeof a === "undefined") return "undefined";
      if (a === null) return "null";
      try {
        return JSON.stringify(a);
      } catch (e) {
        return String(a);
      }
    }
    function forward(lv) {
      return function () {
        var args = Array.prototype.slice.call(arguments);
        var keep = native[lv];
        if (keep) { try { keep.apply(console, arguments); } catch (e) {} }
        var msg = "";
        try {
          msg = args.map(stringifyArg).join(" ");
        } catch (e) {
          msg = String(args);
        }
        try {
          tauriInvoke("log_console", { level: lv, message: msg }, function () {}, function () {});
        } catch (e) {}
      };
    }
    for (i = 0; i < levels.length; i++) {
      try { console[levels[i]] = forward(levels[i]); } catch (e) {}
    }
  })();

  /* --------------------- uncaught errors / rejections -> shell (debug aid) */
  (function () {
    function noop() {}
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("error", function (ev) {
        var m = "(unknown)";
        try { m = ev ? (ev.message || String(ev)) : "(unknown)"; } catch (e) {}
        var at = "";
        try { if (ev && ev.filename) at = " at " + ev.filename + ":" + (ev.lineno || 0); } catch (e) {}
        tauriInvoke("log_console", { level: "error", message: "[uncaught] " + m + at }, noop, noop);
      });
      window.addEventListener("unhandledrejection", function (ev) {
        var r = "(unknown)";
        try {
          var reason = ev && ev.reason;
          r = reason && (reason.stack || reason.message) || (reason ? String(reason) : "(no reason)");
        } catch (e) {}
        tauriInvoke("log_console", { level: "error", message: "[unhandledrejection] " + r }, noop, noop);
      });
    }
  })();

  /* ------------------------------------------------------ path / URL tools */
  function isAbsolutePath(p) {
    if (typeof p !== "string") return false;
    if (p.charAt(0) === "/") return true;
    if (/^[A-Za-z]:[\\/]/.test(p)) return true;
    if (p.indexOf("\\\\") === 0) return true;
    return false;
  }
  function toEvolUrl(p) {
    if (typeof p !== "string") return p;
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, "");
      // file:///C:/... -> C:/... (strip root slash of Windows drive paths)
      if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
    }
    // Any explicit scheme (this one, http(s), tauri, ...) is left untouched.
    if (/^[A-Za-z][A-Za-z0-9+.\-]*:\/\//i.test(p)) return p;
    // Relative URLs pass through so they keep resolving against the page
    // origin (the deployed bundle), exactly as they resolved against the
    // file:// base directory under Electron.
    if (!isAbsolutePath(p)) return p;
    // Absolute filesystem path -> route through the evol:// read protocol.
    return "evol://localhost/read?path=" + encodeURIComponent(p);
  }

  /* ------------------------------------------------------------- builtins */
  var registry = Object.create(null);

  function fileReadSync(p) {
    var url = toEvolUrl(p);
    var req = new XMLHttpRequest();
    req.open("GET", url, false);
    req.responseType = "arraybuffer";
    req.send(null);
    if (req.status !== 200 && req.status !== 0) {
      var e = new Error("ENOENT: no such file or directory, open '" + p + "'");
      e.code = "ENOENT";
      e.errno = -2;
      e.path = p;
      throw e;
    }
    return new Uint8Array(req.response);
  }

  registry["fs"] = {
    readFileSync: fileReadSync,
    existsSync: function (p) {
      try { fileReadSync(p); return true; } catch (e) { return false; }
    },
    writeFile: function (p, d, cb) { writeFileRust(p, d, cb); },
    writeFileSync: function (p, d) { writeFileRust(p, d, function () {}); }
  };

  /* UTF-8 byte encoding (matches Buffer.byteLength semantics of Node's crypto). */
  function utf8Encode(str) {
    var d = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) d.push(c);
      else if (c < 0x800) { d.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else { d.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    }
    return d;
  }

  /* SHA-1 (FIPS 180-4), used by desk.Actions writeCachedFile hashing. */
  function sha1(str) {
    function rotl(x, n) { return (x << n) | (x >>> (32 - n)); }
    var data = utf8Encode(str);
    var i;
    // 64-bit big-endian message length (in bits): 8 bytes, high 4 may be 0.
    var ml = data.length * 8;
    data.push(0x80);
    while (data.length % 64 !== 56) data.push(0);
    for (i = 7; i >= 0; i--) data.push((ml / Math.pow(2, i * 8)) >>> 0 & 0xff);
    var h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
    var w = new Array(80);
    for (i = 0; i < data.length; i += 64) {
      var a = h0, b = h1, c = h2, d = h3, e = h4;
      for (var j = 0; j < 80; j++) {
        if (j < 16) w[j] = (data[i + j * 4] << 24) | (data[i + j * 4 + 1] << 16) | (data[i + j * 4 + 2] << 8) | data[i + j * 4 + 3];
        else w[j] = rotl(w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16], 1);
        var f, k;
        if (j < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (j < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        var tmp = (rotl(a, 5) + f + e + k + w[j]) >>> 0;
        e = d; d = c; c = rotl(b, 30); b = a; a = tmp;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    var out = "";
    [h0, h1, h2, h3, h4].forEach(function (h) {
      for (var k2 = 3; k2 >= 0; k2--) {
        var b2 = (h >> (k2 * 8)) & 0xff;
        out += (b2 < 16 ? "0" : "") + b2.toString(16);
      }
    });
    return out;
  }

  function randomBytes(size) {
    var c = window.crypto || window.msCrypto;
    if (c && c.getRandomValues) {
      var arr = new Uint8Array(size);
      c.getRandomValues(arr);
      return arr;
    }
    var r = new Uint8Array(size);
    for (var i = 0; i < size; i++) r[i] = Math.floor(Math.random() * 256);
    return r;
  }

  registry["crypto"] = {
    createHash: function (algorithm) {
      var chunks = [];
      var test = String(algorithm || "").toLowerCase();
      if (test !== "sha1" && test !== "sha256") {
        throw new Error("crypto.createHash('" + algorithm + "') not supported by eduAnat2 shim");
      }
      return {
        update: function (data) {
          chunks.push(data === undefined ? "" : data);
          return this;
        },
        digest: function (enc) {
          var input = chunks.join("");
          var hex = test === "sha1" ? sha1(input) : sha256(input);
          if (enc === "hex") return hex;
          // Default (no encoding): return bytes, Buffer-like (Node's digest()).
          var bytes = [];
          for (var i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.substr(i, 2), 16));
          var out = new Uint8Array(bytes);
          out.toString = function (fe) {
            if (fe === "hex") return hex;
            var s = "";
            for (var j = 0; j < this.length; j++) s += String.fromCharCode(this[j]);
            return s;
          };
          return out;
        }
      };
    },
    randomBytes: randomBytes,
    getRandomValues: function (arr) {
      var c = window.crypto || window.msCrypto;
      if (c && c.getRandomValues) return c.getRandomValues(arr);
      for (var i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
      return arr;
    }
  };

  function sha256(str) {
    function rr(x, n) { return (x >>> n) | (x << (32 - n)); }
    var K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var data = utf8Encode(str);
    var i;
    var ml = data.length * 8;
    data.push(0x80);
    while (data.length % 64 !== 56) data.push(0);
    for (i = 7; i >= 0; i--) data.push((ml / Math.pow(2, i * 8)) >>> 0 & 0xff);
    var w = new Array(64);
    for (i = 0; i < data.length; i += 64) {
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (var j = 0; j < 64; j++) {
        if (j < 16) w[j] = (data[i + j * 4] << 24) | (data[i + j * 4 + 1] << 16) | (data[i + j * 4 + 2] << 8) | data[i + j * 4 + 3];
        else {
          var s0 = rr(w[j - 15], 7) ^ rr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
          var s1 = rr(w[j - 2], 17) ^ rr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
          w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
        }
        var S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[j] + w[j]) >>> 0;
        var S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var hex = "";
    for (i = 0; i < H.length; i++) {
      var v = H[i].toString(16);
      while (v.length < 8) v = "0" + v;
      hex += v;
    }
    return hex;
  }

  registry["path"] = {
    sep: "/",
    join: function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) {
        var p = arguments[i];
        if (typeof p !== "string" || !p) continue;
        if (isAbsolutePath(p)) parts = [];
        parts.push(String(p).replace(/\\/g, "/"));
      }
      var out = parts.join("/").replace(/\/{2,}/g, "/");
      if (out.indexOf("://") > 0) out = parts.join("/");
      return out;
    },
    basename: function (p, ext) {
      var s = String(p).replace(/\\/g, "/").replace(/\/$/, "");
      var b = s.split("/").pop();
      if (ext && b.slice(-ext.length) === ext) b = b.slice(0, -ext.length);
      return b;
    },
    dirname: function (p) {
      var s = String(p).replace(/\\/g, "/").replace(/\/+$/, "");
      var i = s.lastIndexOf("/");
      return i <= 0 ? (i === 0 ? "/" : ".") : s.slice(0, i);
    },
    extname: function (p) {
      var b = String(p).split(/[\\/]/).pop();
      var i = b.lastIndexOf(".");
      return i > 0 ? b.slice(i) : "";
    },
    normalize: function (p) { return String(p).replace(/\\/g, "/").replace(/\/{2,}/g, "/"); },
    resolve: function () {
      var a = [];
      for (var i = 0; i < arguments.length; i++) if (typeof arguments[i] === "string") a.push(arguments[i]);
      return a.length ? registry["path"].join.apply(null, a) : ".";
    },
    parse: function (p) {
      return {
        root: isAbsolutePath(p) ? "/" : "",
        dir: registry["path"].dirname(p),
        base: registry["path"].basename(p),
        ext: registry["path"].extname(p),
        name: registry["path"].basename(p, registry["path"].extname(p))
      };
    },
    isAbsolute: isAbsolutePath
  };

  registry["util"] = {
    promisify: function (fn) {
      function promisified() {
        var me = this;
        var args = Array.prototype.slice.call(arguments);
        return new Promise(function (resolve, reject) {
          args.push(function (err, result) {
            if (err) reject(err);
            else resolve(result);
          });
          try { fn.apply(me, args); } catch (err2) { reject(err2); }
        });
      }
      return promisified;
    }
  };

  function EventEmitter() { this._events = Object.create(null); }
  EventEmitter.prototype.on = function (name, fn) {
    (this._events[name] = this._events[name] || []).push(fn);
    return this;
  };
  EventEmitter.prototype.addListener = EventEmitter.prototype.on;
  EventEmitter.prototype.once = function (name, fn) {
    var self = this;
    function wrapped() {
      fn.apply(null, arguments);
      self.removeListener(name, wrapped);
    }
    wrapped.listener = fn;
    return self.on(name, wrapped);
  };
  EventEmitter.prototype.removeListener = function (name, fn) {
    var list = this._events[name];
    if (!list) return this;
    this._events[name] = list.filter(function (x) { return x !== fn && x.listener !== fn; });
    return this;
  };
  EventEmitter.prototype.off = EventEmitter.prototype.removeListener;
  EventEmitter.prototype.removeAllListeners = function (name) {
    if (name) delete this._events[name];
    else this._events = Object.create(null);
    return this;
  };
  EventEmitter.prototype.emit = function (name) {
    var list = this._events[name];
    if (!list || !list.length) return false;
    var args = Array.prototype.slice.call(arguments, 1);
    list.slice().forEach(function (fn) { fn.apply(null, args); });
    return true;
  };
  EventEmitter.prototype.listeners = function (name) { return (this._events[name] || []).slice(); };
  EventEmitter.EventEmitter = EventEmitter;
  registry["events"] = EventEmitter;

  /* ---------------------------------------------------- electron / remote */
  registry["electron"] = {
    ipcRenderer: {
      send: function (channel) {
        if (channel === "qx-ready") {
          tauriInvoke("qx_ready", {}, function () {}, function (err) {
            console.warn("[eduAnat2 shim] qx_ready invoke failed:", err);
          });
        }
      },
      sendSync: function (channel, args) {
        if (channel === "prompt") {
          console.warn("[eduAnat2 shim] ipcRenderer.sendSync('prompt') unsupported in Tauri build");
          return args && args.val;
        }
        return null;
      },
      on: function () {}, once: function () {}
    }
  };

  function serializeFilters(filters) {
    if (!Array.isArray(filters)) return null;
    var arr = filters.map(function (f) {
      var exts = (f.extensions || []).filter(function (e) { return e !== "*"; });
      return { name: f.name || "", extensions: exts };
    }).filter(function (f) { return f.extensions.length; });
    return arr.length ? arr : null;
  }

  function showOpenDialogImpl(opts) {
    return new Promise(function (res) {
      tauriInvoke("show_open_dialog", {
        title: opts && opts.title || "",
        filters: serializeFilters(opts && opts.filters)
      }, function (paths) {
        if (!paths || !paths.length) res({ canceled: true, filePaths: [] });
        else res({ canceled: false, filePaths: paths });
      }, function (err) {
        console.warn("[eduAnat2 shim] show_open_dialog failed:", err);
        res({ canceled: true, filePaths: [] });
      });
    });
  }

  function showSaveDialogImpl(opts) {
    return new Promise(function (res) {
      tauriInvoke("show_save_dialog", {
        title: opts && opts.title || "",
        default_path: opts && opts.defaultPath || "",
        filters: serializeFilters(opts && opts.filters)
      }, function (fp) {
        if (!fp) res({ canceled: true, filePath: undefined });
        else res({ canceled: false, filePath: fp });
      }, function (err) {
        console.warn("[eduAnat2 shim] show_save_dialog failed:", err);
        res({ canceled: true, filePath: undefined });
      });
    });
  }

  function showMessageBoxImpl(opts) {
    return new Promise(function (res) {
      tauriInvoke("show_message_box", {
        title: opts && opts.title || "",
        message: opts && opts.message || "",
        kind: opts && opts.type ? String(opts.type) : "info"
      }, function (r) {
        res({ response: r && r.response !== undefined ? r.response : 0 });
      }, function (err) {
        console.warn("[eduAnat2 shim] show_message_box failed:", err);
        res({ response: 0 });
      });
    });
  }

  function bytesToBase64(a) {
    var CH = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var out = [];
    var n = a.byteLength !== undefined ? a.byteLength : a.length;
    var i, x, y, z, w;
    for (i = 0; i < n; i += 3) {
      x = a[i];
      y = i + 1 < n ? a[i + 1] : 0;
      z = i + 2 < n ? a[i + 2] : 0;
      out.push(CH[x >> 2], CH[((x & 3) << 4) | (y >> 4)], i + 1 < n ? CH[((y & 15) << 2) | (z >> 6)] : "=", i + 2 < n ? CH[z & 63] : "=");
    }
    return out.join("");
  }

  function writeFileRust(p, data, cb) {
    try {
      var b64 = bytesToBase64(data);
      tauriInvoke("write_file", { path: p, data: b64 }, function () {
        if (cb) cb();
      }, function (err) {
        console.warn("[eduAnat2 shim] write_file failed:", err);
        if (cb) cb(err);
      });
    } catch (e) {
      if (cb) cb(e);
    }
  }

  /* -------------------------------------------------------------- capture */
  function ensurePreserveDrawingBuffer() {
    var THREE = window.THREE;
    if (!THREE || typeof THREE.WebGLRenderer !== "function") return;
    if (THREE.WebGLRenderer.__evolPreservePatched) return;
    var Base = THREE.WebGLRenderer;
    function PreservedRenderer(options) {
      var inst = new Base(Object.assign({}, options || {}, { preserveDrawingBuffer: true }));
      return inst;
    }
    PreservedRenderer.prototype = Base.prototype;
    THREE.WebGLRenderer = PreservedRenderer;
    THREE.WebGLRenderer.__evolPreservePatched = true;
  }

  function canvasToPngBytes(canvas) {
    var url = canvas.toDataURL("image/png");
    var b64 = url.slice(url.indexOf(",") + 1);
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function snapshotRegion(rect) {
    var x = rect && rect.x !== undefined ? rect.x : (rect && rect.left) || 0;
    var y = rect && rect.y !== undefined ? rect.y : (rect && rect.top) || 0;
    var w = Math.max(1, Math.round(rect && rect.width || (rect && rect.w) || 0));
    var h = Math.max(1, Math.round(rect && rect.height || (rect && rect.h) || 0));
    var out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    var ctx = out.getContext("2d");
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, w, h);
    var canvases = document.getElementsByTagName("canvas");
    for (var i = 0; i < canvases.length; i++) {
      var cv = canvases[i];
      var r = cv.getBoundingClientRect();
      var ix = Math.max(x, r.left);
      var iy = Math.max(y, r.top);
      var rx = Math.min(x + w, r.right);
      var ry = Math.min(y + h, r.bottom);
      if (rx <= ix || ry <= iy || !cv.width || !cv.height) continue;
      ctx.drawImage(cv, ix - r.left, iy - r.top, rx - ix, ry - iy, ix - x, iy - y, rx - ix, ry - iy);
    }
    return out;
  }

  function capturePageImpl(rect) {
    ensurePreserveDrawingBuffer();
    return new Promise(function (resolve) {
      requestAnimationFrame(function () {
        try {
          var reg = rect && (rect.width || rect.height || rect.w || rect.h) ?
            rect : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
          var canvas = snapshotRegion(reg);
          resolve({ toPNG: function () { return canvasToPngBytes(canvas); } });
        } catch (e) {
          console.warn("[eduAnat2 shim] capturePage failed:", e);
          resolve({ toPNG: function () { return new Uint8Array(0); } });
        }
      });
    });
  }

  registry["@electron/remote"] = {
    dialog: {
      showOpenDialog: showOpenDialogImpl,
      showSaveDialog: showSaveDialogImpl,
      showMessageBox: showMessageBoxImpl
    },
    getCurrentWebContents: function () {
      return { capturePage: capturePageImpl };
    },
    require: function (name) {
      return registry[name] || {};
    }
  };

  /* ------------------------------------------------------- XHR URL patch  */
  (function patchXhr() {
    var openOrig = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, async, user, pass) {
      return openOrig.call(this, method, toEvolUrl(url), async, user, pass);
    };
  })();

  /* --------------------------------------------------- shim require host   */
  function hostRequire(id) {
    id = String(id);
    if (Object.prototype.hasOwnProperty.call(cache, id)) return cache[id];
    if (Object.prototype.hasOwnProperty.call(registry, id)) return registry[id];
    if (id === "desk-base") {
      var err = new Error("Cannot find module 'desk-base'");
      err.code = "MODULE_NOT_FOUND";
      throw err;
    }
    var missing = new Error("Cannot find module '" + id + "'");
    missing.code = "MODULE_NOT_FOUND";
    throw missing;
  }

  var cache = Object.create(null);

  /* ------------------------------------------------------ load app bundle  */
  // Some bundled libraries (operative) inspect document script tags at load
  // time.  In a real page preboot.js is itself a <script> tag, so the lookup
  // succeeds; in script-less contexts (tests, dynamic injection) there would
  // be nothing to read.  Guard so the bundle never sees an empty script list.
  if (typeof document !== "undefined" && document.getElementsByTagName &&
      document.getElementsByTagName("script").length === 0) {
    var __guardScript__ = document.createElement("script");
    __guardScript__.src = "evol://localhost/eduAnat2/browser-shim/preboot.js";
    (document.head || document.documentElement).appendChild(__guardScript__);
  }

  var __shimAppBundle__ = __SHIM_APP_BUNDLE__;
  var __shimModule__ = { exports: {} };
  try {
    (new Function("require", "module", "exports", __shimAppBundle__))(
      hostRequire, __shimModule__, __shimModule__.exports
    );
    var __shimReg__ = __shimModule__.exports && __shimModule__.exports.REG;
    if (__shimReg__) {
      Object.keys(__shimReg__).forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(registry, k)) registry[k] = __shimReg__[k];
      });
    }
    // operative is UMD-style: it never assigns module.exports, only window.operative
    // (identical behaviour under Electron's renderer require).  desk-ui's AddLibs
    // shim calls require("operative").setBaseURL(...), so back the registry entry
    // with the global the bundled library installs itself.
    if (registry["operative"] && window.operative) {
      registry["operative"] = window.operative;
    }
  } catch (e) {
    console.error("[eduAnat2 shim] failed to evaluate app-shim bundle:", e);
  }

  window.require = function (id) { return hostRequire(id); };
  window.__eduAnat2Shim = { version: 2, modules: Object.keys(registry) };
})();
