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
      if (
        a instanceof Error ||
        (a && typeof a === "object" && (
          typeof a.stack === "string" ||
          Object.prototype.toString.call(a) === "[object Error]" ||
          Object.prototype.toString.call(a) === "[object DOMException]"
        ))
      ) {
        var header = (a.name ? a.name + ": " : "") + (a.message || "");
        if (a.stack) {
          return (header && a.stack.indexOf(header) !== 0) ? (header + "\n" + a.stack) : a.stack;
        }
        return header || String(a);
      }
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

  /* --------------------------- WebGL availability probe (debug aid) */
  // desk-ui renders the anatomy slices through three.js, i.e. an actual
  // WebGL context.  Electron/Chromium ships a software WebGL fallback;
  // WebKitGTK does not, so on GPU-less machines the viewport goes black
  // with no error.  Log what the webview can actually create.
  (function () {
    // debug aid: compiled out in release shims (__EVOL_DEBUG__ -> 0)
    if (!__EVOL_DEBUG__) return;
    function noop() {}
    function probe() {
      try {
        tauriInvoke("log_console", {
          level: "info",
          message: "[probe] UA: " + (navigator.userAgent || "(unknown)")
        }, noop, noop);
        var canvas = document.createElement("canvas");
        var names = ["webgl2", "webgl", "experimental-webgl"];
        for (var i = 0; i < names.length; i++) {
          try {
            var gl = canvas.getContext(names[i]);
            if (gl) {
              var dbg = gl.getExtension("WEBGL_debug_renderer_info");
              var renderer = "use inspector";
              var vendor = "";
              if (dbg && gl.getParameter) {
                try {
                  vendor += gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
                  renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
                } catch (e) {}
              }
              tauriInvoke("log_console", {
                level: "info",
                message: "[probe] WebGL context '" + names[i] + "' OK (vendor=" +
                  vendor + ", renderer=" + renderer + ")"
              }, noop, noop);
              return;
            }
          } catch (e) {}
        }
        tauriInvoke("log_console", {
          level: "error",
          message: "[probe] WebGL context creation FAILED: webgl2/webgl/experimental-webgl all returned null"
        }, noop, noop);
      } catch (e) {
        tauriInvoke("log_console", {
          level: "error",
          message: "[probe] WebGL probe threw: " + e
        }, noop, noop);
      }
    }
    if (typeof document !== "undefined") {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", probe);
      } else {
        probe();
      }
    }
  })();

  /* ------ float-texture upload probe (debug aid) -------------------------- */
  // The black-volume hypothesis: desk-ui uploads every anatomy slice as a
  // FloatType / LuminanceFormat DataTexture (desk/MPR/Slice.js) and three.js
  // r172 uploads DataTexture via texStorage2D passing the internal format
  // through unchanged -- gl.LUMINANCE, which is NOT a sized format and is
  // rejected by WebGL2 texStorage2D (INVALID_ENUM) in strict implementations
  // like WebKitGTK.  Chromium/ANGLE tolerates the legacy format, so the same
  // Electron app worked.  Secondary suspect: linearFilter:true sets LINEAR
  // filtering, and WebGL2 forbids linear filtering of 32-bit float textures.
  // This probe replicates the exact upload calls on a tiny canvas, draws the
  // texture through the same .x-sampling shader desk-ui uses, and reads the
  // framebuffer back, so "upload rejected" vs "uploaded but not filterable"
  // vs "works" are distinguishable from the log alone.
  // (debug aid: compiled out in release shims -- __EVOL_DEBUG__ -> 0)
  (function () {
    if (!__EVOL_DEBUG__) return;
    function noop() {}
    function log(m) { try { tauriInvoke("log_console", { level: "info", message: m }, noop, noop); } catch (e) {} }

    function probe() {
      var canvas;
      try { canvas = document.createElement("canvas"); } catch (e) { return; }
      canvas.width = 8; canvas.height = 8;
      var gl;
      try { gl = canvas.getContext("webgl2"); } catch (e) {}
      if (!gl) { log("[texprobe] webgl2 unavailable, skipping"); return; }

      var N = 8;
      var data = new Float32Array(N * N);
      for (var i = 0; i < data.length; i++) data[i] = i / (data.length - 1);

      function errName(c) {
        if (c === 0) return "OK";
        if (c === 0x0500) return "INVALID_ENUM";
        if (c === 0x0501) return "INVALID_VALUE";
        if (c === 0x0502) return "INVALID_OPERATION";
        return "0x" + c.toString(16);
      }
      function clearErrs() { while (gl.getError() !== gl.NO_ERROR) {} }
      function errs() {
        var out = [];
        var e;
        while ((e = gl.getError()) !== gl.NO_ERROR) out.push(errName(e));
        return out.length ? out.join(",") : "OK";
      }

      function compile(type, src) {
        var s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        return s;
      }
      var prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, [
        "attribute vec2 aPos;",
        "varying vec2 vUv;",
        "void main(){ vUv = vec2(aPos.x*0.5+0.5, aPos.y*0.5+0.5); gl_Position = vec4(aPos,0.0,1.0); }"
      ].join("\n")));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, [
        "precision highp float;",
        "uniform sampler2D t;",
        "varying vec2 vUv;",
        // same .x sample as desk/MPR/Slice FRAGMENTSHADERFLOATSLICER
        "void main(){ gl_FragColor = vec4(texture2D(t, vUv).x); }"
      ].join("\n")));
      gl.linkProgram(prog);
      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, "t"), 0);
      var buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      var aPos = gl.getAttribLocation(prog, "aPos");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      function readBack() {
        var px = new Uint8Array(N * N * 4);
        gl.readPixels(0, 0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, px);
        var non = 0, mx = 0, sum = 0;
        for (var p = 0; p < N * N * 4; p += 4) { var v = px[p]; if (v) non++; if (v > mx) mx = v; sum += v; }
        return non + "/" + (N * N) + " nonblack, max=" + mx + ", mean=" + (sum / (N * N)).toFixed(1);
      }

      function makeTex(filt) {
        var t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
      }

      function run(name, setup) {
        clearErrs();
        setup(makeTex(gl.LINEAR));
        var uploadErr = errs();
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        var drawErr = errs();
        var px = "readback threw";
        try { px = readBack(); } catch (e) { px = "readback threw " + e; }
        log("[texprobe] " + name + " | upload=" + uploadErr + " draw=" + drawErr + " | " + px);
      }

      // A : exact three.js r172 DataTexture path (texStorage2D + LUMINANCE)
      run("A  texStorage2D(LUMINANCE,FLOAT)", function (t) {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.LUMINANCE, N, N);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, N, gl.LUMINANCE, gl.FLOAT, data);
      });
      // B : WebGL1-style texImage2D + LUMINANCE (allowed in WebGL2?)
      run("B  texImage2D(LUMINANCE,FLOAT)", function (t) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, N, N, 0, gl.LUMINANCE, gl.FLOAT, data);
      });
      // C : RED/R32F (sized!) with LINEAR filter -> sized, but R32F is not
      // filterable in WebGL2 (invalid combination -> incomplete texture)
      run("C  texStorage2D(R32F) LINEAR", function (t) {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, N, N);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, N, gl.RED, gl.FLOAT, data);
      });
      // D : RED/R32F with NEAREST filter -> the fully compliant 32-bit path
      run("D  texStorage2D(R32F) NEAREST", function (t) {
        var tt = makeTex(gl.NEAREST);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, N, N);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, N, gl.RED, gl.FLOAT, data);
      });
      // E : half-float RED/R16F keeps linear filtering (WebGL2 filterable)
      run("E  texStorage2D(R16F) LINEAR", function (t) {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16F, N, N);
        var half = new Uint16Array(N * N);
        var f32s = new Float32Array(1), u32s = new Uint32Array(f32s.buffer);
        function h(x) {
          f32s[0] = x; var u = u32s[0];
          var sign = (u >>> 16) & 0x8000;
          var exp = (u >>> 23) & 0xff;
          var mant = u & 0x7fffff;
          if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
          exp = exp - 127 + 15;
          if (exp >= 0x1f) return sign | 0x7c00;
          if (exp <= 0) { if (exp < -10) return sign; mant |= 0x800000; return sign | (mant >>> (14 - exp)); }
          return sign | (exp << 10) | (mant >> 13);
        }
        for (var k = 0; k < half.length; k++) half[k] = h(data[k]);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, N, gl.RED, gl.HALF_FLOAT, half);
      });
      // F : same as E but feeding the raw Float32Array (no CPU conversion) -
      //      WebGL2 spec allows float->half conversion at upload time; some
      //      implementations accept it.  If this works, the fix is a one-line
      //      internal-format change and three.js needs no data rewriting.
      run("F  texStorage2D(R16F) LINEAR rawF32", function (t) {
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16F, N, N);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, N, gl.RED, gl.HALF_FLOAT, data);
      });

      // also probe WebGL1 float extensions (fallback viability)
      try {
        var c1 = document.createElement("canvas");
        var g1 = c1.getContext("webgl") || c1.getContext("experimental-webgl");
        if (g1) {
          var n1 = g1.getExtension("OES_texture_float") ? "yes" : "no";
          var n2 = g1.getExtension("OES_texture_float_linear") ? "yes" : "no";
          log("[texprobe] webgl1: OES_texture_float=" + n1 + " OES_texture_float_linear=" + n2);
        } else {
          log("[texprobe] webgl1 unavailable");
        }
      } catch (e) {}
    }

    if (typeof document !== "undefined") {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", probe);
      } else {
        probe();
      }
    }
  })();

  /* ---------------------- render self-check (debug aid) ------------------ */
  // desk-ui uploads every anatomy slice as a FloatType LuminanceFormat
  // texture (data = raw voxel Float32Array) and decodes it in the fragment
  // shader, then applies the LUT.  WebKitGTK and Chromium can diverge on
  // float-texture support and filterability, which turns the volume view
  // black while `getContext('webgl2')` itself still succeeds.  This hook
  // wraps the three.js renderer and, once a frame actually draws something,
  // reads the framebuffer back and logs what painted -- so "nothing drawn"
  // and "drawn but black" are distinguishable from logs alone.
  // (debug aid: compiled out in release shims -- __EVOL_DEBUG__ -> 0)
  (function () {
    if (!__EVOL_DEBUG__) return;
    function noop() {}
    function log(m) { try { tauriInvoke("log_console", { level: "info", message: m }, noop, noop); } catch (e) {} }
    function err(m) { try { tauriInvoke("log_console", { level: "error", message: m }, noop, noop); } catch (e) {} }

    // jsdom (shim-check) has window+timers but no AppleWebKit UA; skip there
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    if (!/AppleWebKit/.test(navigator.userAgent || "")) return;

    function hookRenderer(proto) {
      if (!proto || proto.__eduAnatRenderHooked) return;
      proto.__eduAnatRenderHooked = true;
      var orig = proto.render;
      var samples = 0;
      var lastKey = "";
      var lastSampleAt = 0;
      proto.render = function (scene, camera) {
        var out;
        try { out = orig.apply(this, arguments); } catch (e) { err("[render] render threw: " + e); }
        try {
          var now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
          var info = this.info;
          // log any sampled frame (even zero-draw) so "nothing drawn" and
          // "drawn but black" are distinguishable; calls= is part of the line
          if (samples < 60 && now - lastSampleAt > 2500) {
            lastSampleAt = now;
            var gl = this.getContext ? this.getContext() : null;
            if (gl && gl.drawingBufferWidth > 64 && gl.drawingBufferHeight > 64) {
              var w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
              var px = new Uint8Array(w * h * 4);
              gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
              var n = 0, sumL = 0, black = 0, white = 0, diff = 0, mn = 255, mx = 0;
              for (var y = 0; y < h; y += 8) {
                for (var x = 0; x < w; x += 8) {
                  var i = (y * w + x) * 4;
                  var r = px[i], g = px[i + 1], b = px[i + 2];
                  var lum = (r + g + b) / 3;
                  n++; sumL += lum;
                  if (r + g + b === 0) black++;
                  else if (r === 255 && g === 255 && b === 255) white++;
                  diff += Math.abs(r - g) + Math.abs(g - b);
                  if (lum < mn) mn = lum;
                  if (lum > mx) mx = lum;
                }
              }
              var key = Math.round(sumL / n) + "/" + Math.round(mx);
              if (key !== lastKey) {
                lastKey = key;
                samples++;
                var gerr = "noerror";
                try { gerr = (gl.getError() === 0) ? "noerror" : "GLError=" + gl.getError(); } catch (e) {}
                log("[render] frame " + w + "x" + h +
                  " meanLum=" + (sumL / n).toFixed(1) +
                  " min=" + Math.round(mn) + " max=" + Math.round(mx) +
                  " black=" + black + "/" + n +
                  " white=" + white + "/" + n +
                  " color=" + Math.round(diff / n) +
                  " calls=" + (info && info.render ? info.render.calls : 0) +
                  " tris=" + (info && info.render ? info.render.triangles : 0) +
                  " tex=" + (info && info.memory ? info.memory.textures : 0) + " " + gerr);
              }
            }
          }
        } catch (e) {
          err("[render] readback threw: " + e);
        }
        return out;
      };
    }

    var tries = 0;
    var timer = setInterval(function () {
      try {
        if (!window.THREE || !THREE.WebGLRenderer) {
          if (++tries > 120) clearInterval(timer);   /* give up after ~30s */
          return;
        }
        hookRenderer(THREE.WebGLRenderer.prototype);
        if (THREE.WebGL1Renderer && THREE.WebGL1Renderer.prototype) {
          hookRenderer(THREE.WebGL1Renderer.prototype);
        }
        clearInterval(timer);
        log("[render] three.js r" + (THREE.REVISION || "?") + " render hook installed");
      } catch (e) {}
    }, 250);
  })();

  /* ------------------- WebGL2 float-slice texture compat ----------------- */
  // desk/MPR/Slice.js creates each MPR slice texture empty and then mutates
  // it in place (Slice.js:121-131): filters -> type=FloatType ->
  // format=LuminanceFormat.  Under WebGL2 LUMINANCE is NOT a sized internal
  // format, so three.js r172's texStorage2D(LUMINANCE) is rejected with
  // INVALID_ENUM and the texture never uploads => black slices while geometry
  // still renders.  Chromium/ANGLE tolerated the legacy format (Electron
  // worked); WebKitGTK follows the spec.  Probe verdict on this machine:
  //   A LUMINANCE texStorage2D        -> INVALID_ENUM  (never uploaded)
  //   C R32F + LINEAR (filterable?)   -> uploaded but samples BLACK
  //   D R32F + NEAREST                -> 63/64 nonblack  (no smoothing)
  //   E R16F + LINEAR (half-float)    -> 63/64 nonblack  <-- chosen path
  // So: remap LuminanceFormat -> RedFormat and FloatType -> HalfFloatType,
  // converting the voxel data Float32Array -> Uint16Array half floats at
  // texture upload.  R16F is a sized, WebGL2-filterable format, so LINEAR
  // interpolation keeps working.  Property accessors, not a constructor hook,
  // because every relevant field is assigned after construction, and the data
  // itself is replaced per slice via texture.image (desk/MPR/Slice.js).
  (function () {
    function noop() {}
    // The remap itself is functional and always active; only its log lines
    // are gated by the __EVOL_DEBUG__ build flag (no-op in release shims).
    function log(m) {
      if (!__EVOL_DEBUG__) return;
      try { tauriInvoke("log_console", { level: "info", message: m }, noop, noop); } catch (e) {}
    }

    // only the real webview matters (jsdom in shim-check has no WebKit UA)
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    if (!/AppleWebKit/.test(navigator.userAgent || "")) return;

    function hasWebGL2() {
      try {
        var c = document.createElement("canvas");
        return !!(c.getContext("webgl2"));
      } catch (e) { return false; }
    }

    var tries = 0;
    var timer = setInterval(function () {
      try {
        if (!window.THREE || !THREE.DataTexture) {
          if (++tries > 200) clearInterval(timer);   // give up after ~50s
          return;
        }
        if (!hasWebGL2()) { clearInterval(timer); return; }  // WebGL1: leave untouched
        patchDataTexture(THREE.DataTexture.prototype, THREE);
        clearInterval(timer);
        log("[dtex] float-slice DataTexture remap installed (Luminance->Red, Float->R16F/half, LINEAR kept)");
      } catch (e) {}
    }, 250);

    function patchDataTexture(proto, THREE) {
      if (proto.__eduAnatDtexPatched) return;
      proto.__eduAnatDtexPatched = true;

      var FLOAT = THREE.FloatType;
      var HALF = THREE.HalfFloatType;
      var LUM = THREE.LuminanceFormat;
      var RED = THREE.RedFormat;
      var logsLeft = 3;

      function note(t, why) {
        if (logsLeft > 0) {
          logsLeft--;
          log("[dtex] remapped texture: " + why + " (id=" + (t.id !== undefined ? t.id : "?") + ")");
        }
      }

      // IEEE-754 binary32 -> binary16, as DataUtils.toHalfFloat (bit-twiddling,
      // this is the exact path probe E validated on this webview).
      function toHalf(src) {
        var n = src.length;
        var out = new Uint16Array(n);
        var f = new Float32Array(1);
        var u = new Uint32Array(f.buffer);
        for (var i = 0; i < n; i++) {
          f[0] = src[i];
          var x = u[0];
          var sign = (x >>> 16) & 0x8000;
          var exp = (x >>> 23) & 0xff;
          var mant = x & 0x7fffff;
          if (exp === 0xff) {                       // +/-inf, NaN
            out[i] = sign | 0x7c00 | (mant ? 0x200 : 0);
            continue;
          }
          exp = exp - 127 + 15;
          if (exp >= 0x1f) { out[i] = sign | 0x7c00; continue; }  // overflow -> inf
          if (exp <= 0) {                          // subnormal / underflow -> 0
            if (exp < -10) { out[i] = sign; continue; }
            mant |= 0x800000;
            out[i] = sign | (mant >>> (14 - exp));
            continue;
          }
          out[i] = sign | (exp << 10) | (mant >> 13);
        }
        return out;
      }

      // format: LuminanceFormat has no sized WebGL2 internal format -> RedFormat
      Object.defineProperty(proto, "format", {
        configurable: true,
        get: function () {
          return this._evolFmt !== undefined ? this._evolFmt : THREE.RGBAFormat;
        },
        set: function (v) {
          if (v === LUM) { this._evolFmt = RED; note(this, "Luminance->Red"); return; }
          this._evolFmt = v;
        }
      });

      // minFilter / magFilter: pass through unchanged.  LINEAR is legal once the
      // texture is R16F; only a non-converted FloatType texture would be
      // non-filterable, and the image setter below guarantees conversion.
      Object.defineProperty(proto, "minFilter", {
        configurable: true,
        get: function () {
          return this._evolMin !== undefined ? this._evolMin : THREE.LinearFilter;
        },
        set: function (v) {
          this._evolMin = v;
        }
      });
      Object.defineProperty(proto, "magFilter", {
        configurable: true,
        get: function () {
          return this._evolMag !== undefined ? this._evolMag : THREE.LinearFilter;
        },
        set: function (v) {
          this._evolMag = v;
        }
      });

      // type: a texture desk-ui declares FloatType is presented to three.js as
      // HalfFloatType so R16F gets uploaded -- but only once its image data has
      // actually been converted (UploadTypeGuard).  If desk-ui later flips the
      // texture back to e.g. UnsignedByteType (its RGB path), we follow along
      // and stop converting.
      Object.defineProperty(proto, "type", {
        configurable: true,
        get: function () {
          if (this._evolTyp === FLOAT && this._evolHalfReady) return HALF;
          return this._evolTyp !== undefined ? this._evolTyp : THREE.UnsignedByteType;
        },
        set: function (v) {
          this._evolTyp = v;
          if (v !== FLOAT) this._evolHalfReady = false;
          if (v === FLOAT && this._evolImg && this._evolImg.data instanceof Float32Array) {
            this._evolImg.data = toHalf(this._evolImg.data);
            this._evolHalfReady = true;
            note(this, "data->half, typed as R16F");
          }
        }
      });

      // image: desk-ui replaces texture.image per slice (Slice.js:1245).  When
      // the texture is a float slice, convert the arriving Float32Array in
      // place so three.js never sees float data alongside HALF_FLOAT.
      Object.defineProperty(proto, "image", {
        configurable: true,
        get: function () {
          return this._evolImg !== undefined ? this._evolImg : null;
        },
        set: function (v) {
          if (v && v.data !== undefined && this._evolTyp === FLOAT) {
            if (v.data instanceof Float32Array) {
              v = { data: toHalf(v.data), width: v.width, height: v.height };
              this._evolHalfReady = true;
              note(this, "image converted f32->f16");
            } else {
              this._evolHalfReady = false;   // RGB / byte data: report true type
            }
          }
          this._evolImg = v;
        }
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
    var out = new Uint8Array(req.response);
    /* ---- debug aid: log binary reads (name, size, 2x32-bit hash) ----
       Gated by the __EVOL_DEBUG__ build flag; release shims skip the
       full-length rolling hash entirely (it is O(file size)). */
    if (__EVOL_DEBUG__) {
      try {
        if (out && out.length >= 1024) {
          var fname = String(p).split(/[\\/]/).pop();
          // full-length rolling hash; cheap enough for the volume/mesh loads
          var h1 = 0x9E3779B9, h2 = 0x85EBCA77;
          for (var hi = 0; hi < out.length; hi++) {
            h1 = Math.imul(h1 ^ out[hi], 2654435761);
            h2 = Math.imul(h2 ^ out[hi], 1597334677);
          }
          h1 = (h1 ^ (h1 >>> 13)) >>> 0;
          h2 = (h2 ^ (h2 >>> 13)) >>> 0;
          tauriInvoke("log_console", {
            level: "info",
            message: "[fs] read '" + fname + "' " + out.length + " bytes hash=" +
              ("00000000" + h1.toString(16)).slice(-8) + ("00000000" + h2.toString(16)).slice(-8)
          }, function () {}, function () {});
        }
      } catch (e) {}
    }
    return out;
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
        defaultPath: opts && opts.defaultPath || "",
        filters: serializeFilters(opts && opts.filters)
      }, function (fp) {
        if (typeof fp === "string" && fp.indexOf("file://") === 0) {
          fp = decodeURIComponent(fp.slice(7));
        }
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
  function makePreservedThree(THREE) {
    if (!THREE || typeof THREE.WebGLRenderer !== "function") return THREE;
    if (THREE.WebGLRenderer.__evolPreservePatched) return THREE;
    var Base = THREE.WebGLRenderer;
    function PreservedRenderer(options) {
      return new Base(Object.assign({}, options || {}, { preserveDrawingBuffer: true }));
    }
    PreservedRenderer.prototype = Base.prototype;
    PreservedRenderer.__evolPreservePatched = true;
    try {
      var desc = Object.getOwnPropertyDescriptor(THREE, "WebGLRenderer");
      if (!desc || desc.writable || desc.set) {
        THREE.WebGLRenderer = PreservedRenderer;
        return THREE;
      }
    } catch (e) {}
    // three@0.188+ exposes an ESM namespace object with readonly properties;
    // wrap it with Object.create so WebGLRenderer is overridden and AddLibs
    // can still attach loader/control properties onto the extensible wrapper.
    return Object.create(THREE, {
      WebGLRenderer: { value: PreservedRenderer, enumerable: true, configurable: true, writable: true }
    });
  }

  function ensurePreserveDrawingBuffer() {
    if (!window.THREE) return;
    var wrapped = makePreservedThree(window.THREE);
    if (wrapped !== window.THREE) window.THREE = wrapped;
  }

  // Patch THREE.WebGLRenderer synchronously the moment desk.core.AddLibs sets
  // window.THREE, so every renderer is created with preserveDrawingBuffer:true
  // (otherwise capturePageImpl reads cleared/black WebGL buffers).
  (function watchThreeForPreserve() {
    if (typeof window === "undefined") return;
    if (window.THREE) {
      ensurePreserveDrawingBuffer();
      return;
    }
    try {
      var _three;
      Object.defineProperty(window, "THREE", {
        configurable: true,
        enumerable: true,
        get: function () { return _three; },
        set: function (val) {
          _three = makePreservedThree(val);
        }
      });
    } catch (e) {}
  })();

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
      var sx = cv.width / (r.width || cv.width);
      var sy = cv.height / (r.height || cv.height);
      ctx.drawImage(
        cv,
        (ix - r.left) * sx,
        (iy - r.top) * sy,
        (rx - ix) * sx,
        (ry - iy) * sy,
        ix - x,
        iy - y,
        rx - ix,
        ry - iy
      );
    }
    return out;
  }

  function cropCanvas(src, rect, viewW, viewH) {
    var x = rect && rect.x !== undefined ? rect.x : (rect && rect.left) || 0;
    var y = rect && rect.y !== undefined ? rect.y : (rect && rect.top) || 0;
    var w = Math.max(1, Math.round((rect && rect.width) || (rect && rect.w) || 0));
    var h = Math.max(1, Math.round((rect && rect.height) || (rect && rect.h) || 0));
    var sx = src.width / (viewW || src.width);
    var sy = src.height / (viewH || src.height);
    var out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    var ctx = out.getContext("2d");
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, x * sx, y * sy, w * sx, h * sy, 0, 0, w, h);
    return out;
  }

  function capturePageImpl(rect) {
    ensurePreserveDrawingBuffer();
    return new Promise(function (resolve) {
      requestAnimationFrame(function () {
        var reg = rect && (rect.width || rect.height || rect.w || rect.h) ?
          rect : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
        var hti = registry["html-to-image"];
        if (hti && typeof hti.toCanvas === "function" && document.body) {
          hti.toCanvas(document.body, {
            pixelRatio: window.devicePixelRatio || 1,
            skipFonts: true,
            cacheBust: false
          }).then(function (fullCanvas) {
            var viewW = document.documentElement.clientWidth || window.innerWidth;
            var viewH = document.documentElement.clientHeight || window.innerHeight;
            var cropped = cropCanvas(fullCanvas, reg, viewW, viewH);
            resolve({ toPNG: function () { return canvasToPngBytes(cropped); } });
          }).catch(function (e) {
            console.warn("[eduAnat2 shim] html-to-image failed, falling back to canvas-only capture:", e);
            try {
              var canvas = snapshotRegion(reg);
              resolve({ toPNG: function () { return canvasToPngBytes(canvas); } });
            } catch (e2) {
              console.warn("[eduAnat2 shim] capturePage failed:", e2);
              resolve({ toPNG: function () { return new Uint8Array(0); } });
            }
          });
          return;
        }
        try {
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

  // Tell desk-web / desk-ui 3.10+ to run in offline/static mode (no Socket.IO
  // server exists in Tauri; without desk_startup_script, deskWeb.Actions.connect()
  // falls through to __initNode() and hangs initAsync() on the splash screen).
  if (typeof window.desk_startup_script === "undefined") {
    window.desk_startup_script = "";
  }

  window.require = function (id) { return hostRequire(id); };
  // appVersion is stamped from package.json by shim-build.js at generate time,
  // so the app never has to fetch a possibly-missing dist/package.json.
  // Keep this name free of the "__" prefix: qooxdoo's transpiler mangles
  // __-names inside app code (Quircks.getVersion reads window.evolAppVersion).
  window.evolAppVersion = __EVOL_APP_VERSION__;
  window.__eduAnat2Shim = {
    version: 2,
    appVersion: __EVOL_APP_VERSION__,
    modules: Object.keys(registry)
  };
})();
