//! EduAnat2 Tauri shell.
//!
//! The qooxdoo/desk-ui frontend is compiled unmodified into `compiled/dist`
//! and served from the bundled webview.  A preboot shim (`preboot.js`)
//! polyfills the Electron renderer API surface:
//!
//! - file reads are remapped through the `evol://` custom URI scheme
//!   (`GET evol://localhost/read?path=<encoded absolute path>`);
//! - file dialogs and message boxes are forwarded to the Tauri commands
//!   defined here and mirror Electron's `{ canceled, filePaths }` /
//!   `{ canceled, filePath }` / `{ response }` return shapes;
//! - `fs.writeFile*` forwards base64-encoded bytes to `write_file`;
//! - `ipcRenderer.send('qx-ready')` forwards to `qx_ready`, which reveals
//!   the (invisibly-created) main window once the app has booted.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Deserialize;
use std::time::Duration;
use tauri::http::header::{ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_TYPE};
use tauri::http::{Response, StatusCode};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// A native file-dialog filter, mirroring Electron's `{name, extensions}` shape.
#[derive(Debug, Deserialize)]
struct DialogFilter {
    name: Option<String>,
    extensions: Option<Vec<String>>,
}

fn apply_filters<R: tauri::Runtime>(
    builder: tauri_plugin_dialog::FileDialogBuilder<R>,
    filters: Option<Vec<DialogFilter>>,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    let mut builder = builder;
    if let Some(filters) = filters {
        for f in filters {
            let exts: Vec<String> = f
                .extensions
                .unwrap_or_default()
                .into_iter()
                .map(|e| e.trim_start_matches('.').to_string())
                .filter(|e| !e.is_empty() && e != "*")
                .collect();
            if !exts.is_empty() {
                let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
                builder = builder.add_filter(f.name.unwrap_or_default(), &ext_refs);
            }
        }
    }
    builder
}

fn file_path_to_string(file: tauri_plugin_dialog::FilePath) -> String {
    // FilePath is either a `file://`/`content://` Url or a plain PathBuf;
    // Display prints the usable path string for both variants.
    file.to_string()
}

/// Show the main window once the qooxdoo app reports itself ready, and close
/// the splash window (mirrors the Electron-era native splash screen).
#[tauri::command]
fn qx_ready(app: tauri::AppHandle) {
    eprintln!("[eduAnat2] qx_ready invoked - qooxdoo app booted, showing window");
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Electron `dialog.showOpenDialog` equivalent.
/// Returns `null` when canceled, otherwise the selected paths.
///
/// Must be `async`: Tauri runs sync commands on the main thread, where the
/// dialog plugin's `blocking_*` pickers deadlock (the callback-based picker
/// needs the GTK/wry event loop to make progress).
#[tauri::command]
async fn show_open_dialog(
    app: tauri::AppHandle,
    title: Option<String>,
    filters: Option<Vec<DialogFilter>>,
) -> Option<Vec<String>> {
    let mut builder = app.dialog().file();
    if let Some(t) = title.as_deref().filter(|t| !t.is_empty()) {
        builder = builder.set_title(t);
    }
    let builder = apply_filters(builder, filters);
    builder
        .blocking_pick_files()
        .map(|files| files.into_iter().map(file_path_to_string).collect())
}

/// Electron `dialog.showSaveDialog` equivalent.
/// Returns `null` when canceled, otherwise the chosen path.
///
/// `async` for the same main-thread deadlock reason as `show_open_dialog`.
#[tauri::command]
async fn show_save_dialog(
    app: tauri::AppHandle,
    title: Option<String>,
    default_path: Option<String>,
    filters: Option<Vec<DialogFilter>>,
) -> Option<String> {
    let mut builder = app.dialog().file();
    if let Some(t) = title.as_deref().filter(|t| !t.is_empty()) {
        builder = builder.set_title(t);
    }
    let mut dir_set = false;
    if let Some(dp) = default_path.as_deref().filter(|d| !d.is_empty()) {
        let p = std::path::Path::new(dp);
        if let Some(parent) = p.parent().filter(|par| !par.as_os_str().is_empty()) {
            builder = builder.set_directory(parent);
            dir_set = true;
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(dp);
        builder = builder.set_file_name(name);
    }
    if !dir_set {
        let default_dir = app
            .path()
            .picture_dir()
            .or_else(|_| app.path().desktop_dir())
            .or_else(|_| app.path().home_dir())
            .ok();
        if let Some(dir) = default_dir {
            builder = builder.set_directory(dir);
        }
    }
    let builder = apply_filters(builder, filters);
    builder.blocking_save_file().map(file_path_to_string)
}

/// Electron `dialog.showMessageBox` equivalent. The shim does not forward
/// Electron's button labels, so the native dialog always offers an "OK"
/// button and reports response index 0 (mirroring Electron's default).
#[derive(serde::Serialize)]
struct MessageDialogReply {
    response: u32,
}

/// `async` for the same main-thread deadlock reason as `show_open_dialog`.
#[tauri::command]
async fn show_message_box(
    app: tauri::AppHandle,
    title: Option<String>,
    message: Option<String>,
    kind: Option<String>,
) -> MessageDialogReply {
    let kind = match kind.as_deref() {
        Some("error") => MessageDialogKind::Error,
        Some("warning") => MessageDialogKind::Warning,
        _ => MessageDialogKind::Info,
    };
    let mut builder = app
        .dialog()
        .message(message.unwrap_or_default())
        .kind(kind)
        .buttons(MessageDialogButtons::Ok);
    if let Some(t) = title.filter(|t| !t.is_empty()) {
        builder = builder.title(t);
    }
    let response = match builder.blocking_show_with_result() {
        tauri_plugin_dialog::MessageDialogResult::Ok
        | tauri_plugin_dialog::MessageDialogResult::Yes
        | tauri_plugin_dialog::MessageDialogResult::Custom(_) => 0,
        _ => 1,
    };
    MessageDialogReply { response }
}

/// Forwards browser `console.*` output from the preboot shim so webview
/// log/error messages appear on the shell's stderr (WebKitGTK swallows them).
/// Used for diagnosing runtime issues such as the black volume renderer.
#[tauri::command]
fn log_console(level: String, message: String) {
    eprintln!("[webview:{level}] {message}");
}

/// Electron `fs.writeFile` equivalent: the shim sends base64-encoded bytes.///
/// Runs the disk IO on a blocking pool thread so volume-sized saves don't
/// freeze the UI thread.
#[tauri::command]
async fn write_file(path: String, data: String) -> Result<(), String> {
    let bytes = BASE64
        .decode(data.as_bytes())
        .map_err(|e| format!("invalid base64 payload: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = std::path::Path::new(&path);
        if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("cannot create {parent:?}: {e}"))?;
            }
        }
        std::fs::write(target, bytes).map_err(|e| format!("cannot write {path}: {e}"))
    })
    .await
    .map_err(|e| format!("write task failed: {e}"))?
}

fn evol_responder(status: StatusCode, ctype: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, ctype)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(ACCESS_CONTROL_ALLOW_METHODS, "GET")
        .body(body)
        .expect("static response head is valid")
}

/// Core `evol://read` logic: parse the query string, read the requested path
/// and reply with CORS + MIME-typed body. Split out so it is unit-testable.
fn read_evol_path(query: &str) -> Response<Vec<u8>> {
    let decoded_path = tauri::Url::parse(&format!("evol://localhost/?{query}"))
        .ok()
        .and_then(|url| {
            url.query_pairs()
                .find(|(key, _)| key == "path")
                .map(|(_, value)| value.into_owned())
        })
        .unwrap_or_default();

    if decoded_path.is_empty() {
        return evol_responder(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", b"missing path parameter".to_vec());
    }
    match std::fs::read(&decoded_path) {
        Ok(bytes) => {
            let mime = mime_guess::from_path(&decoded_path)
                .first_or_octet_stream()
                .essence_str()
                .to_string();
            evol_responder(StatusCode::OK, &mime, bytes)
        }
        Err(err) => {
            eprintln!("[eduAnat2] evol:// MISS {decoded_path}: {err}");
            let msg = format!("cannot read {decoded_path}: {err}");
            evol_responder(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", msg.into_bytes())
        }
    }
}

/// Serves `evol://localhost/read?path=<url-encoded absolute path>`.
///
/// The preboot shim remaps `fs.readFileSync`/XHR to this scheme so the
/// qooxdoo bundle can keep reading meshes, volumes and other user data.
/// `*` is allowed because the page origin differs from `evol://` on every
/// platform (see tauri's custom-protocol CORS notes).
fn handle_evol_scheme<R: tauri::Runtime>(
    _ctx: tauri::UriSchemeContext<R>,
    request: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let query = request.uri().query().unwrap_or_default();
    read_evol_path(query)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(body: &Response<Vec<u8>>) -> StatusCode {
        body.status()
    }

    #[test]
    fn evol_serves_a_file_with_cors() {
        let mut path = std::env::temp_dir();
        path.push("eduanat2-evol-test.nii.gz");
        std::fs::write(&path, b"fake nifti payload").unwrap();

        let resp = read_evol_path(&format!("path={}", path.display()));
        assert_eq!(status(&resp), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        assert_eq!(
            resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
            Some("application/gzip") // guess for .gz
        );
        assert_eq!(resp.body().as_slice(), b"fake nifti payload");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn evol_missing_file_is_404() {
        let mut path = std::env::temp_dir();
        path.push("eduanat2-does-not-exist.nii");
        let resp = read_evol_path(&format!("path={}", path.display()));
        assert_eq!(status(&resp), StatusCode::NOT_FOUND);
        assert_eq!(
            resp.headers()
                .get(ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
    }

    #[test]
    fn evol_missing_query_is_bad_request() {
        let resp = read_evol_path("");
        assert_eq!(status(&resp), StatusCode::BAD_REQUEST);
        let resp = read_evol_path("other=1");
        assert_eq!(status(&resp), StatusCode::BAD_REQUEST);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("evol", handle_evol_scheme)
        .setup(|app| {
            #[cfg(debug_assertions)]
            if std::env::var("EDUANAT2_DEVTOOLS").as_deref() != Ok("0") {
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }

            // Safety net: reveal the window even if `qx-ready` never fires.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(30));
                if let Some(splash) = handle.get_webview_window("splash") {
                    let _ = splash.close();
                }
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.show();
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            qx_ready,
            show_open_dialog,
            show_save_dialog,
            show_message_box,
            write_file,
            log_console
        ])
        .run(tauri::generate_context!())
        .expect("error while running EduAnat2");
}
