# Electron → Tauri port guide (EduAnat2)

EduAnat2 was ported from an Electron shell to Tauri v2 (December 2026). This
document explains how the port works — the pieces that had to be built, why
they exist, and how to reproduce or adapt them — because the same recipe can
be reused to convert *other* desk-ui apps that currently sit on Electron
("desk-tauri").

The key idea of the whole port: **the qooxdoo/desk-ui frontend is left
unmodified**. All of Electron's renderer API surface is emulated by a
*browser shim* injected before the compiled bundle, and a thin Rust shell
provides the native capabilities (file dialogs, file IO, window control).
If a frontend only uses Electron APIs that the shim covers, it ports without
a single edit to `source/class`.

---

## 1. Overall architecture

```
┌────────────────────────────────────────────────────────────┐
│  Tauri (Rust) shell — src-tauri/src/lib.rs                 │
│  • windows: "main" (hidden until qx-ready) + "splash"      │
│  • commands: qx_ready, show_open_dialog, show_save_dialog, │
│    show_message_box, write_file, log_console               │
│  • evol:// URI scheme serving arbitrary absolute paths     │
└───────────────┬──────────────────────────┬─────────────────┘
                │ IPC (invoke)             │ custom protocol
                ▼                          ▼
┌────────────────────────────────────────────────────────────┐
│  WebView (WebKitGTK / WebKit / WebView2)                   │
│  compiled/dist/index.html                                  │
│   └─ preboot.shim (preboot.js)  ← injected first           │
│        ├─ window.require() + npm registry (app-shim.js)    │
│        ├─ node builtins: fs / crypto / path / util / ...   │
│        ├─ electron + @electron/remote stubs                │
│        ├─ fs.readFileSync → evol:// read protocol          │
│        ├─ console.* → log_console (shell stderr)           │
│        └─ WebGL2 slice-format remaps (R16F half-float)     │
│   └─ compiled qooxdoo bundle (index.js)  ← unchanged       │
└────────────────────────────────────────────────────────────┘
```

Layers, bottom-up:

1. **Rust shell** (`src-tauri/`) — owns the windows, registers the IPC
   commands and the `evol://` protocol responders, embeds `compiled/dist` at
   compile time.
2. **Preboot shim** (`scripts/shim-preboot.tpl.js` + `scripts/shim-build.js`)
   — runs before anything else in the webview and emulates the Electron
   renderer environment the bundle was written against.
3. **Frontend** (`source/`, desk-ui from node_modules) — untouched.

---

## 2. The Rust shell

### 2.1 Windows (`src-tauri/tauri.conf.json`)

| option | value | why |
|---|---|---|
| `main` | `visible: false` | hidden until the app has booted, avoiding a blank flash |
| `splash` | 410×402, frameless, always-on-top, skipTaskbar, `url: resource/eduAnat2/splash.html` | native splash, mirrors the old Electron splash window |
| `mainBinaryName` | `"EduAnat2"` | Tauri derives the executable name from the Rust crate (`edu-anat-2`); this renames the built binary to `EduAnat2` (affects `tauri build`, not `cargo build`) |
| `frontendDist` | `"../compiled/dist"` | embedded at compile time |
| `withGlobalTauri` | `true` | exposes `window.__TAURI__.core.invoke`, which the shim uses for IPC |

### 2.2 Commands (`src-tauri/src/lib.rs`)

| Tauri command | Electron equivalent | notes |
|---|---|---|
| `qx_ready` | `ipcRenderer.once('qx-ready', …)` main-process handler | shows the main window, closes the splash |
| `show_open_dialog` | `dialog.showOpenDialog` | async (Tauri sync commands deadlock the dialog plugin on the main thread); returns `null` on cancel, shim maps it to `{canceled, filePaths}` |
| `show_save_dialog` | `dialog.showSaveDialog` | same async rule |
| `show_message_box` | `dialog.showMessageBox` | the shim does not forward button labels, so the dialog always offers OK and reports `response = 0` |
| `write_file` | `fs.writeFile*` | receives base64 bytes, runs on a blocking pool thread |
| `log_console` | (dev aid) | forwards webview `console.*` to the shell's stderr — WebKitGTK swallows console output |

All dialog commands are `async` because Tauri's sync commands run on the
main thread, where the dialog plugin's blocking pickers deadlock.

### 2.3 The `evol://` protocol

The shim remaps every absolute-path read (XHR and `fs.readFileSync`) to

```
evol://localhost/read?path=<url-encoded absolute path>
```

`handle_evol_scheme` / `read_evol_path` in `lib.rs` decode the query, read the
file, and answer with the guessed MIME type + `Access-Control-Allow-Origin: *`
(the page origin differs from `evol://` on every platform). Missing files get
an `ENOENT`-shaped error and the shell logs `evol:// MISS <path>` so stale
autoloaded paths are easy to spot in the console.

### 2.4 Boot / splash sequence

1. Tauri creates `splash` (visible) and `main` (hidden).
2. The bundle boots in `main`; its boot script may show `splash.png` inline.
3. At the end of the app's `main()`, the frontend calls
   `require('electron').ipcRenderer.send('qx-ready')` → shim → `invoke('qx_ready')`.
4. `qx_ready` closes the splash and shows + focuses the main window.
5. A 30-second safety thread in `setup` shows the main window (and closes the
   splash) even if `qx-ready` never fires.

---

## 3. The preboot shim

### 3.1 Files

| file | role |
|---|---|
| `scripts/shim-preboot.tpl.js` | **template** with `__EVOL_DEBUG__`, `__EVOL_APP_VERSION__`, `__SHIM_APP_BUNDLE__` tokens |
| `scripts/shim-glue.cjs` | esbuild entry: the small set of npm modules that escape to the *global* `window.require` (xss, heap, kdt, numeric, jstat, d3, billboard.js, operative, xterm, ace, …) |
| `scripts/shim-build.js` | substitutes tokens + injects the esbuild bundle, writes `source/resource/eduAnat2/browser-shim/{preboot.js,app-shim.js}` |
| `scripts/shim-check.js` | jsdom boot harness — evaluates the generated preboot and asserts the globals the bundle depends on (46 assertions) |
| `source/resource/eduAnat2/browser-shim/` | **generated output** (gitignored, always regenerated by `npm run shim*`) |

Why only a few modules: the qooxdoo bundle already inlines most npm
dependencies under its own browserify-style registry. Only the modules that
desk code reaches through the *global* `window.require` need to be in the
shim registry. Everything else comes back `MODULE_NOT_FOUND` (deliberately:
`desk-base` throws it and consumer code is expected to catch it — the shim
harness asserts this stays the case).

### 3.2 What the shim emulates

**node builtins** (hand-rolled, no Node in the webview):

| module | provides |
|---|---|
| `fs` | `readFileSync` (sync XHR through `evol://`), `existsSync`, `writeFile` / `writeFileSync` (→ `write_file`, base64) |
| `crypto` | `createHash('sha1'|'sha256'|'md5')` via WebCrypto, constants |
| `path` | `basename`, `dirname`, `join`, `extname`, `resolve`, `parse`, `sep`, … |
| `util` | `promisify`, `inherits`, `format`, … |
| `events` | minimal `EventEmitter` |
| `process` | the few fields desk code reads (`platform` mapping, `env` fallbacks, …) |

**electron / @electron/remote:**

| API | implementation |
|---|---|
| `ipcRenderer.send` | only `'qx-ready'` → `invoke('qx_ready')` |
| `ipcRenderer.sendSync('prompt', …)` | warns + returns the given default |
| `ipcRenderer.on/once` | no-ops (no streamed events in use) |
| `dialog.showOpenDialog / showSaveDialog / showMessageBox` | promisified wrappers over the Tauri commands, returning Electron-shaped results (`{canceled, filePaths}` / `{canceled, filePath}` / `{response}`) |
| `getCurrentWebContents().capturePage` | screenshot via `ipcRenderer`-style stub (best-effort) |
| `@electron/remote.require` | falls back to the shim registry |

**console → shell** — every `console.*` level is forwarded to `log_console`
because WebKitGTK otherwise swallows it. `[uncaught]` / `[unhandledrejection]`
handlers forward real errors too. Debug-only aids (`[probe]`, `[texprobe]`,
`[render]`, `[dtex]`, `[fs]`) are gated — see below.

### 3.3 Debug-gating (`__EVOL_DEBUG__`)

The shim used to log, per boot:

- `[probe]` WebGL context availability
- `[texprobe]` float-texture upload probe (compiles shaders, draws)
- `[render]` three.js render self-check (framebuffer readback, 2.5 s run)
- `[dtex]` half-float DataTexture remap notes (per texture)
- `[fs]` binary-read logging incl. a full-length rolling hash (O(n), real cost)

That was useful while debugging the WebGL2 black-slices problem, but is
noise (and cost) in production. `shim-build.js` replaces `__EVOL_DEBUG__`
with `1` (dev) or `0` (release) at generate time:

```
npm run shim              # debug aids ON  (dev default)
npm run shim -- --release # debug aids OFF
npm run shim:release      # same as --release
npm run qooxdoo           # full dev frontend chain (debug shim)
npm run qooxdoo:release   # full release frontend chain (silent shim)
```

Rules that must stay true when touching the gating:

- The functional fix (the R16F/Red remap) stays active in **both** modes —
  only its `log()` lines are gated.
- `[uncaught]`/`[unhandledrejection]` and the general console forward stay in
  release — they are real diagnostics, not aids.
- `shim-check.js` must pass in both modes (currently 46/46).

CI release builds use `qooxdoo:release` so distributed bundles embed the
silent shim.

### 3.4 Version stamping (`__EVOL_APP_VERSION__`)

The status bar / About dialog show the app version. In Electron it came from
a deployed `package.json`, which only exists when `extra.sh` runs — bare
`compile && deploy` loops (and some CI paths) 404'd it and the app showed
`"?"`. The shim now stamps the version into the **preboot itself**:

```
window.evolAppVersion = __EVOL_APP_VERSION__;   // substituted from package.json
window.__eduAnat2Shim = { version, appVersion, modules };
```

`Quircks.getVersion()` reads `window.evolAppVersion` first, then falls back
to `fetch('package.json')` for non-Tauri contexts.

> **Gotcha** — the global is deliberately **not** `__`-prefixed on the app
> side. qooxdoo's transpiler mangles `__`-names inside app code
> (`window.__eduAnat2Shim` came out as `window.__eduAnat2Shim__P_5_5`,
> undefined at runtime → still `"?"`). Keep any frontend-visible global free
> of the `__` prefix; it is fine in the preboot (which is not transpiled).

### 3.5 WebGL2 slice rendering fixes

The Linux/WebKitGTK webview rejected the app's float slice textures, leaving
the MPR views black. Two shim-level remaps fixed it without touching desk-ui:

1. **Luminance → Red + R32F + NEAREST** (`d9b3312`) — WebKitGTK dropped
   `LUMINANCE`/`LUMINANCE_ALPHA` float support.
2. **Float → R16F half-float + LINEAR** (`6e03ab6`) — restoring linear
   filtering (smoothed MPR) requires the filterable half-float format; the
   shim converts the texture data `float → half` at upload.

Where it lives: the shim patches the texture upload path desk-ui uses
(`desk/MPR/Slice.js`) by intercepting at the WebGL/texture boundary from the
preboot, so `desk-ui` source stays pristine. Both patches are active in dev
and release; only their log lines are gated.

---

## 4. Build chains

```
# dev / debug (default)                                  # release
npm install                                              npm install
npm run qooxdoo           ──or──>  npm run qooxdoo:release
cd src-tauri && cargo build          cd src-tauri && npx tauri build
```

| command | does |
|---|---|
| `npm run shim` | build dev shim (debug aids ON) |
| `npm run shim:release` | build release shim (debug aids OFF) |
| `npm run compile` | `qx-rs compile --target source` + `qx-rs compile --target build` (fallback: `npm run compile:qx`) |
| `npm run deploy` | `qx-rs deploy --clean --out compiled/dist` (bare, **no** `extra.sh`; fallback: `npm run deploy:qx`) |
| `npm run qooxdoo` | full dev chain: shim + setDate + qx package + compile + deploy + `extra.sh` |
| `npm run qooxdoo:release` | same with `shim:release` |
| `npm run build` | clean + buildApps(qooxdoo) + `tauri build` — **note: debug shim**, use `qooxdoo:release` + `tauri build` for release bundles |
| `./extra.sh` | copies `package.json` into each `compiled/{source,build,dist}` and stamps `${compileTime}` into each `index.html` |

Bare `compile && deploy` skips `extra.sh`: fine for iteration, but the
`package.json` / `${compileTime}` stamping only happens through the
`qooxdoo*` chains (and getVersion no longer depends on `package.json`
anyway, since the shim carries the version).

**Bundle outputs** land in `src-tauri/target/release/bundle/` (deb/rpm/appimage on
Linux, dmg on macOS, msi/nsis on Windows). The executable binary name is
`EduAnat2` thanks to `mainBinaryName`.

**CI** (`.github/workflows/build.yml`) builds the frontend with
`npm run qooxdoo:release` on ubuntu-22.04 / macos-latest / windows-latest,
runs `shim-check.js`, then `tauri build`, and uploads bundles.

---

## 5. Porting desk-electron → desk-tauri (recipe)

If you have a desk-ui app currently running on Electron, the cleanest path is
to copy EduAnat2's pattern. Things to check, in order:

### 5.1 What the frontend needs from the host

Grep the frontend for:

```
require("electron")        require('electron')
@electron/remote           process.platform / process.cwd / __dirname
fs.readFileSync            new XMLHttpRequest() with absolute paths
```

EduAnat2 uses only: `ipcRenderer.send('qx-ready')`, `dialog.show*`,
`@electron/remote.dialog`, `fs.readFileSync/existsSync/writeFile*`,
`getCurrentWebContents().capturePage`, and node builtins. The shim in section
3 covers exactly that surface. Enumerate your app's needs the same way and
extend the stubs before anything else.

### 5.2 The checklist

1. **Copy the shell**: `src-tauri/` (Cargo.toml, tauri.conf.json, lib.rs).
   Set `productName`, `mainBinaryName`, window labels, `frontendDist` to your
   `compiled/dist`.
2. **Copy the shim build**: `scripts/shim-preboot.tpl.js`, `shim-glue.cjs`,
   `shim-build.js`, `shim-check.js`; add the `npm run` scripts.
3. **Adjust `shim-glue.cjs`** to require the *additional* npm modules your
   app reaches via global `window.require` (keep esbuild literal-require
   style so they get bundled).
4. **Adjust the node-builtin stubs** for anything extra (`fs` variants,
   `os`, `child_process`…).
5. **Adjust the electron/remote stubs** for messages your app sends
   (`ipcRenderer.send` channels besides `qx-ready`, `remote.getCurrentWindow`,
   `shell.openExternal`…). Map each to a Tauri command or a no-op.
6. **Wire your own `qx-ready` equivalent**: point `ipcRenderer.send('qx-ready')`
   → your Rust command that reveals the main window (+ any splash teardown).
7. **Keep dialogs async** in Rust (see 2.2: sync commands deadlock the dialog
   plugin).
8. **Keep the version stamping pattern**: `window.evolAppVersion` in the
   preboot, **no `__` prefix** in names the transpiler will see; fall back to
   `fetch('package.json')` for pure-web builds.
9. **Tease apart debug aids from real diagnostics** (3.3) before shipping:
   gate the noisy ones behind `__EVOL_DEBUG__`, keep `[uncaught]` /
   `[unhandledrejection]` and console forwarding.
10. **Test WebGL2 on the target's own webview** early. WebKitGTK is the
    strictest: Luminance float textures and non-filterable formats will fail
    there. Reuse the shim's probe + `shim-check.js` to verify context and
    texture formats before debugging the app.
11. **CI**: replicate `build.yml`; use the release frontend chain so bundles
    embed the silent shim.

### 5.3 Known pitfalls

| thing | symptom | fix |
|---|---|---|
| sync Rust dialog command | deadlock (dialog never opens) | make the command `async` |
| frontend global with `__` prefix | version/`?` shows fallback | bypass it, or rename without the prefix |
| `extra.sh` not run | `fetch('package.json')` 404 → `"?"` | stamp version into the shim |
| WebView2 vs WebKitGWK vs WebKit | same bundle, different float-texture support | shim-level format remap (R16F half-float is the portable path) |
| `mainBinaryName` not set | binary called `edu-anat-2` | set it (crate name differs from product name) |
| WebKitGTK console silent | no webview logs in CI | console → `log_console` forwarding |

---

## 6. Edition rules

- `desk-ui` is a **global npm link** (`npm link desk-ui` on the dev machine),
  consumed with the try/catch consumer shim in the app; it is **never** a
  project dependency. Don't edit `desk-ui` source — fix above/below it
  (shim/preboot for host issues, app code for eduAnat2's own code).
- Generated shim output is gitignored; always regenerate with `npm run shim*`.
- `extra.sh` must run for the compiled index.html to get its compileTime
  stamp (and a copy of package.json); use the `qooxdoo*` chains.
- When changing the gating, run `shim-check.js` in both modes and boot the
  binary: release boot logs should contain **zero** `[dtex]/[probe]/
  [texprobe]/[render]/[fs]` lines and still show `qx_ready` and real errors.
