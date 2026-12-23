# eduAnat2 — `qx-rs` Migration & npm Dependency Upgrade Notes

Date: 2026-12-22

This report documents the `qx-rs` compiler switch, the subsequent npm module upgrade, the root cause and workaround for the splash-screen hang, and compatibility notes to keep on hand if rolling back or fixing upstream.

---

## 1. Summary of Changes & Versions

### Git Commits
- **`qx-rs` (`main`)** — `a097f35`: `fix: support compile.json libraries and chain pre-existing global require`
  - `crates/qx-core/src/config.rs`
  - `crates/qx-core/src/compiler.rs`
  - `crates/qx-core/src/bundle.rs`
  - `crates/qx-cli/src/main.rs`
- **`eduAnat2` (`tauri`)** — `87457e0`: `build: switch qooxdoo compiler to qx-rs with :qx fallbacks`
  - `package.json`, `package-lock.json`, `docs/ELECTRON-TO-TAURI.md`
  - Untracked backup retained at `compiled-qx/`

### npm Dependency Changes (uncommitted in `package.json`)

| Package | Before | After |
| :--- | :--- | :--- |
| `@qooxdoo/framework` | `7.7.2` | `7.9.4` |
| `@xterm/addon-fit` | `^0.10.0` | `^0.11.0` |
| `@xterm/xterm` | `^5.5.0` | `^6.0.0` |
| `ace-builds` | `^1.36.2` | `^1.45.2` |
| `billboard.js` | `^3.11.2` | `^4.2.1` |
| `bowser` | `2.11.0` | `2.15.1` |
| `chroma-js` | `3.1.2` | `3.3.0` |
| `d3` | `^7.9.0` | `^7.9.2` |
| `desk-ui` | `3.7.0` | `3.9.0` |
| `esbuild` | `^0.28.0` | `^0.28.2` |
| `jsdom` | `^29.1.1` | `^31.3.0` |
| `lodash` | `4.17.21` | `4.18.1` |
| `qx-rs` | *(added)* | `^0.1.6` |
| `socket.io-client` | `4.8.1` | `4.8.4` |
| `three` | `0.172.0` | `0.188.0` |
| `xss` | `^1.0.15` | `^1.0.17` |

*(Unchanged: `@tauri-apps/cli`, `async`, `events`, `heap`, `jstat`, `kdt`, `numeric`, `operative`, `papaya-viewer`, `random-js`.)*

---

## 2. Splash-Screen Hang (`desk-ui` `3.7.0` → `3.9.0`)

### Root Cause
In `desk-ui` `3.9.0`, `desk.Actions` added `this.__addHistoryToWindow()` in its constructor, which registers a `"changeReady"` listener **before** `desk.Actions.init()` / `initAsync()` registers its own resolver.

In offline Tauri mode (no backend server, no `desk-base`, no `cache/responses.json`), `desk.Actions` fires `"changeReady"` with:
- `this.__engine = false`
- `this.__recordedActions = null`
- `this.__socket = null`

Failure chain:
1. `desk.Actions.__addHistoryToWindow()`'s `"changeReady"` listener runs first and constructs `new desk.FileBrowser()`.
2. `desk.FileBrowser` opens `"data"` → calls `desk.FileSystem.readDir("data")` (`FileSystem.js:402-410`).
3. `readDir` calls `desk.Actions.execute({ action: 'ls', directory: 'data', stdout: true }, cb)`.
4. `desk.Actions.__execute` calls `this.__socket.emit('action', params)` (`Actions.js:261`), throwing:
   ```
   TypeError: Cannot read properties of null (reading 'emit')
   ```
5. That synchronous exception aborts `qx.event.dispatch.Direct.dispatchEvent`'s listener loop before `desk.Actions.initAsync()`'s listener executes.
6. `await desk.Actions.initAsync()` in `eduAnat2.Application.main()` hangs indefinitely, so `ipcRenderer.send('qx-ready')` is never sent and the splash window stays open.

### Secondary Pitfall
`desk.FileBrowser.__expandDirectoryListing` (`FileBrowser.js:922-928`) calls `files.sort(...)` without checking `err`:
```js
desk.FileSystem.readDir(directory, function (err, files) {
  children.removeAll();
  files.sort(this.__caseInsensitiveSort2);
  ...
```
If an offline `execute()` wrapper invokes `callback(err)` synchronously, `readDir` calls back with `(err, null)`, throwing:
```
TypeError: Cannot read properties of null (reading 'sort')
```
which again aborts `"changeReady"` dispatch inside the same listener.

### Workaround Applied in `eduAnat2`
Added a wrapper around `desk.Actions.execute` in `source/class/eduAnat2/Application.js` (lines 54–82), right before `await desk.Actions.initAsync()`:

```js
const origExecute = desk.Actions.execute;
desk.Actions.execute = function (params, options, callback, context) {
	try {
		return origExecute.apply(this, arguments);
	} catch (err) {
		if (!desk.Actions.getEngine() && !desk.Actions.getInstance().getSocket()) {
			if (typeof options === "function") {
				context = callback;
				callback = options;
			}
			if (typeof callback === "function") {
				if (params && params.action === "ls") {
					setTimeout(() => callback.call(context, null, { stdout: "[]" }), 0);
				} else {
					setTimeout(() => callback.call(context, err), 0);
				}
			}
			return null;
		}
		throw err;
	}
};
```

Notes:
- Always calls `origExecute` first, leaving server (`getEngine()` truthy) and statified (`__recordedActions`) modes untouched.
- Catches only when `!getEngine() && !getSocket()`.
- Defers callback invocation via `setTimeout(..., 0)` to match async `execute` semantics and avoid aborting `"changeReady"`.
- Returns `{ stdout: "[]" }` for offline `ls` so `FileBrowser.__expandDirectoryListing` receives an empty array instead of `null`.

### Recommended Upstream Fixes in `desk-ui`
1. In `desk.Actions.__addHistoryToWindow()`, guard `new desk.FileBrowser()` creation when offline (e.g. only instantiate when a socket or recorded backend is available, or lazily when opening the Actions window).
2. In `desk.FileBrowser.__expandDirectoryListing()`, check `if (err || !files) return;` before calling `files.sort(...)`.

---

## 3. `three` `0.172.0` → `0.188.0` Compatibility Notes

- **`THREE.LuminanceFormat` removed (`undefined` in r188)**:
  - Still referenced in `desk-ui`'s `source/class/desk/MPR/Slice.js:126` (`this.__texture.format = THREE.LuminanceFormat;`).
  - In Tauri/WebKitGTK, `scripts/shim-preboot.tpl.js` currently still remaps it by accident (`v === LUM` evaluates `undefined === undefined`, so `format` is set to `THREE.RedFormat`).
  - Non-WebKit / pure-web builds (where the preboot shim does not run) may hit an `undefined` texture format until `desk/MPR/Slice.js` is updated to `THREE.RedFormat`.
- **`THREE.WebGL1Renderer` removed (`undefined` in r188)**:
  - Only referenced in `desk/THREE/Scene.js:68` when `THREE.useWebGL1` is truthy. `eduAnat2` leaves `THREE.useWebGL1` commented out, so normal execution uses `THREE.WebGLRenderer`.
- **CJS deprecation warning**:
  - `require("three")` logs a deprecation warning at startup (`Replace const THREE = require("three") with import * as THREE from "three"`).
- **Verified present in `three` `0.188.0`**:
  - `OBJLoader`, `PLYLoader`, `STLLoader`, `XYZLoader`, `TransformControls`, `DragControls`, `BufferGeometryUtils.mergeVertices`, `RedFormat` (`1028`), `FloatType` (`1015`), `HalfFloatType` (`1016`), `RGBAFormat` (`1023`).

---

## 4. Qooxdoo `7.7.2` → `7.9.4` Note

- At runtime, Qooxdoo `7.9.4` logs a deprecation warning:
  ```
  Using deprecated behaviour of not breaking on non-POJOs when marshalling.
  Please set the environment setting "qx.data.marshal.Json.breakOnNonPojos" to enable the new behaviour.
  ```
- This can be silenced by setting `"qx.data.marshal.Json.breakOnNonPojos": true` in `compile.json` under `environment` (matching `desk-ui/compile.json`), after checking that no code relies on marshalling non-POJOs.

---

## 5. `qx-rs` Migration Notes & `compiled-qx` Comparison

### Fixes Needed in `qx-rs` (commit `a097f35`)
1. **`compile.json` `"libraries"` support**: `eduAnat2/compile.json` lists `"libraries": ["node_modules/desk-ui", "."]`, which `qx-rs` `0.1.6` did not read.
2. **Outer `require` chaining & `MODULE_NOT_FOUND`**: `qx-rs` `0.1.6`'s CommonJS wrapper overwrote `globalThis.require` without delegating unknown IDs to a pre-existing `window.require` (installed by Tauri's `preboot.js` for `electron`, `@electron/remote`, `fs`, and `desk-base`).

### Important Build Caveat (`qx-rs` `0.1.6` on npm)
The published `qx-rs` `0.1.6` npm binary does **not** yet contain commit `a097f35`. Until a new version (e.g. `0.1.7`) is tagged/published and `eduAnat2/package.json` is bumped, local builds require:

```bash
QX_RS_BIN=/home/valette/git/desk-dev/qx-rs/target/release/qx-rs npm run qooxdoo
```

*(Fallbacks `npm run compile:qx` and `npm run deploy:qx` remain available.)*

### Parity Check vs `compiled-qx/` (on pre-upgrade deps: qx `7.7.2`, `desk-ui` `3.7.0`, `three` `0.172.0`)
- **Build times**: `source` **672.30 ms**, `build` **1509.23 ms**, `deploy` **1437.59 ms**
- **Warnings**: Same expected warnings (`com.zenesis.qx.upload.UploadButton`/`UploadMgr` in `desk.Uploader`, and `desk-base` required from `desk.Actions` / `desk.FileSystem`).
- **Structure**:
  - `dist/` (excl. `transpiled/`): **139 vs 139** — exact match
  - `build/` (excl. `transpiled/`): **141 vs 141** — exact match
  - `source/` (excl. `transpiled/`): **143 vs 144** — `eduAnat2/index.js.map` (119 B) omitted by `qx-rs`
  - `db.json` libraries: **4 vs 4** (`desk`, `eduAnat2`, `qxfileio`, `qx`) — exact match
  - `db.json` classes: **515 vs 515** (`build`), **519 vs 519** (`source`) — exact match
  - `package-0.js` locales: **3 vs 3** (`C`, `en`, `fr`) — exact match
  - `package-0.js` resources & `dist/resource/`: **134 vs 134** — exact match, **0 byte diffs** (excl. `buildDate.txt`)
  - `package-0.js` translations: `en` **1 vs 1** (exact match); `fr` **65 vs 67** (missing two `@qooxdoo/framework` `msgid_plural` entries: `'%1 of %2 rows'` and `'%1 rows'`)
  - `commonjs-browserify.js` modules: **48 vs 48** — exact match
  - All 6 `index.html` files: exact match (modulo timestamp)
- **Sizes**:
  - `dist/eduAnat2/index.js`: **5,732,236 B** (`qx-rs`) vs **6,328,087 B** (`qx`) (**−595,851 B**)
  - `build/eduAnat2/index.js`: **5,732,271 B** (`qx-rs`) vs **6,328,121 B** (`qx`) (**−595,850 B**)
  - `build/eduAnat2/index.js.map`: **7,353,332 B** (`qx-rs`) vs **1,995,013 B** (`qx`)
  - `source/eduAnat2/index.js`: **42,780 B** (`qx-rs`) vs **45,850 B** (`qx`)
  - `source/eduAnat2/commonjs-browserify.js`: **7,420,534 B** (`qx-rs`) vs **7,929,700 B** (`qx`)
  - `source/eduAnat2/polyfill.js`: **280,584 B** (`qx-rs`) vs **280,583 B** (`qx`)
  - `source/eduAnat2/package-0.js`: **34,029 B** (`qx-rs`) vs **31,758 B** (`qx`)

---

## 6. Blank Window (`chroma-js` + `qx-rs`) & Debug Console/DevTools

### Root Cause of Blank Window in WebKitGTK
Running the real WebKitGTK binary revealed:
```
TypeError: undefined is not an object (evaluating 'chroma.scale')
eduAnat2.FuncLayer.prototype.createUI()
```
- `desk-ui` `3.9.0`'s `desk.core.AddLibs` unwraps `chroma-js` via `subField: "default"` (Browserify/Babel ESM interop).
- With `qx-rs` (Rolldown), `chroma-js` `3.3.0` resolves its package `"exports"."require"` (`./dist/chroma.cjs`), which exports the `chroma` function directly with no `.default` property, leaving `window.chroma` as `undefined`.
- `eduAnat2.Application.main()` caught that `TypeError` in `try { ... } catch (e) { console.warn(e); }` before adding the UI containers, then sent `qx-ready`, revealing a blank window.
- Because `scripts/shim-preboot.tpl.js`'s `stringifyArg()` previously called `JSON.stringify(a)` on `Error` instances, the error was printed as `[webview:warn] {}`.

### Fixes Applied
1. **`source/class/eduAnat2/Application.js`**: Right after `await desk.Actions.initAsync()`, restore `window.chroma` when missing:
   ```js
   if ( !window.chroma ) {
       const chromaMod = require( "chroma-js" );
       window.chroma = chromaMod.default || chromaMod;
   }
   ```
2. **`scripts/shim-preboot.tpl.js`** (+ assertion in **`scripts/shim-check.js`**): Updated `stringifyArg()` to serialize `Error`/`DOMException` name, message, and stack instead of `"{}"`.
3. **`src-tauri/src/lib.rs`**: In debug builds (`#[cfg(debug_assertions)]`, active for `npx tauri dev`), automatically call `window.open_devtools()` on the `"main"` window unless `EDUANAT2_DEVTOOLS=0` is set. Compiled out of release builds.

*(Note: Upstream `desk-ui/source/class/desk/core/AddLibs.js` has the same `subField: "default"` assumption for `chroma-js` — and `subField: "chalk"` for `chalk` — under `qx-rs`.)*

---

## 7. Verification Results (Post-Upgrade + Fixes)

- `QX_RS_BIN=/home/valette/git/desk-dev/qx-rs/target/release/qx-rs npm run qooxdoo`: exited `0` (`source` `659.04 ms` / `523` classes, `build` `1457.10 ms` / `519` classes, `deploy` `1566.90 ms`).
- `node scripts/shim-check.js`: passed all assertions including `console.warn(Error) forwards message/stack`.
- `cargo test --manifest-path src-tauri/Cargo.toml`: `3 passed; 0 failed`.
- `cargo build --manifest-path src-tauri/Cargo.toml`: debug binary built cleanly.
- `EDUANAT2_DEVTOOLS=0 timeout -k 2 10 xvfb-run -a src-tauri/target/debug/edu-anat-2`: booted cleanly with `qx_ready invoked`, `three.js r188 render hook installed`, `float-slice DataTexture remap installed`, and **no** `chroma.scale` or uncaught errors (only the expected `desk-base` fallback log, `require("three")` deprecation, and qooxdoo non-POJO marshal warning).
- Remember to rebuild/restart the release Tauri binary (`npm run tauri build` or `npm run dev`) when distributing.

*(Note: `npm run shim` outputs grew from ~1979 KB / 2064 KB to ~2511 KB / 2605 KB after the dependency updates.)*
