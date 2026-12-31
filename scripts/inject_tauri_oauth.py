#!/usr/bin/env python3
"""
Injects zero-dependency Rust loopback OAuth handler (start_windows_oauth)
into Tauri v2 src-tauri/src/lib.rs so OpenMoneybook Windows Desktop opens
the user's real system browser for Google Sign-In and receives the callback
on 127.0.0.1:<ephemeral_port> via GitHub Pages oauth-callback.html.
"""
import os
import json

LIB_RS = r"""use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::Command;
use std::time::{Duration, Instant};

#[tauri::command]
fn open_moneybook_page(url: String) -> Result<(), String> {
    let allowed = if let Some(tag) = url.strip_prefix("https://github.com/nskaran00/FinanceAppTest/releases/tag/") {
        !tag.is_empty() && tag.chars().all(|c| c.is_ascii_digit() || c == '.' || c == 'v')
    } else if let Some(id) = url.strip_prefix("https://docs.google.com/spreadsheets/d/").and_then(|s| s.strip_suffix("/edit")) {
        !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    } else { false };
    if !allowed { return Err("Unsupported destination".into()); }
    Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url])
        .spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_windows_oauth(auth_url_base: String, nonce: String) -> Result<String, String> {
    if !auth_url_base.starts_with("https://accounts.google.com/o/oauth2/v2/auth") {
        return Err("Invalid OAuth authorization URL.".to_string());
    }
    if nonce.is_empty() || !nonce.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("Invalid OAuth nonce.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to start local OAuth callback listener: {}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect local callback port: {}", e))?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to configure OAuth listener: {}", e))?;

        let state_val = format!("win_{}_{}", port, nonce);
        let full_url = format!("{}&state={}", auth_url_base, state_val);

        #[cfg(target_os = "windows")]
        {
            Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &full_url])
                .spawn()
                .map_err(|e| format!("Could not open Windows browser for Google Sign-In: {}", e))?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            Command::new("xdg-open")
                .arg(&full_url)
                .spawn()
                .map_err(|e| format!("Could not open browser for Google Sign-In: {}", e))?;
        }

        let deadline = Instant::now() + Duration::from_secs(180);
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path_part = first_line.split_whitespace().nth(1).unwrap_or("");

                    let html_body = "<!DOCTYPE html><html><head><meta charset='UTF-8'><title>OpenMoneybook Signed In</title><style>body{margin:0;font-family:system-ui,sans-serif;background:#0b0f19;color:#f0f6fc;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center}.c{background:#161b22;border:1px solid #30363d;border-radius:14px;padding:24px;max-width:360px}h2{margin:0 0 8px;color:#3fb950}p{color:#a5b1be;font-size:14px}</style></head><body><div class='c'><h2>Signed in to OpenMoneybook</h2><p>You can close this browser tab and return to the OpenMoneybook Desktop app.</p></div><script>setTimeout(function(){try{window.close();}catch(e){}},1200);</script></body></html>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        html_body.len(),
                        html_body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();

                    if path_part.starts_with("/callback?") {
                        return Ok(path_part.to_string());
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(e) => return Err(format!("OAuth callback listener error: {}", e)),
            }
        }
        Err("Google Sign-In timed out waiting for browser callback.".to_string())
    })
    .await
    .map_err(|e| format!("OAuth task join error: {}", e))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![start_windows_oauth, open_moneybook_page])
        .run(tauri::generate_context!())
        .expect("error while running OpenMoneybook desktop application");
}
"""

lib_path = os.path.join("src-tauri", "src", "lib.rs")
os.makedirs(os.path.dirname(lib_path), exist_ok=True)
with open(lib_path, "w", encoding="utf-8") as f:
    f.write(LIB_RS)
print(f"Injected Tauri Windows OAuth handler into {lib_path}")

conf_path = os.path.join("src-tauri", "tauri.conf.json")
if os.path.exists(conf_path):
    with open(conf_path, "r", encoding="utf-8") as f:
        conf = json.load(f)
    conf.setdefault("app", {})
    conf["app"]["withGlobalTauri"] = True
    with open(conf_path, "w", encoding="utf-8") as f:
        json.dump(conf, f, indent=2)
    print(f"Enabled withGlobalTauri in {conf_path}")
