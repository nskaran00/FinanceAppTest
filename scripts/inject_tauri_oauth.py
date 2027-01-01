#!/usr/bin/env python3
"""
Injects Rust loopback OAuth handler (start_windows_oauth)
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
fn installation_info(app: tauri::AppHandle) -> (String,String) {
    use tauri::Manager;
    let mode=std::env::current_exe().ok().and_then(|path|{
        let dir=path.parent()?;
        if dir.join("uninstall.exe").is_file(){return Some("Windows EXE");}
        for key in ["ProgramFiles","ProgramFiles(x86)"] {
            if let Some(base)=std::env::var_os(key) {
                if dir==std::path::Path::new(&base).join("OpenMoneybook") {return Some("Windows MSI");}
            }
        }
        None
    }).unwrap_or("Windows");
    (mode.into(),app.package_info().version.to_string())
}

#[tauri::command]
fn open_moneybook_page(url: String) -> Result<(), String> {
    let allowed = if let Some(tag) = url.strip_prefix("https://github.com/nskaran00/FinanceAppTest/releases/tag/") {
        !tag.is_empty() && tag.chars().all(|c| c.is_ascii_digit() || c == '.' || c == 'v')
    } else if let Some(id) = url.strip_prefix("https://docs.google.com/spreadsheets/d/").and_then(|s| s.strip_suffix("/edit")) {
        !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    } else { false };
    let base="https://github.com/nskaran00/FinanceAppTest/releases/";
    let installer=url.strip_prefix(&format!("{}download/",base)).and_then(|s|s.split_once('/')).map(|(tag,file)|{
        tag.starts_with('v') && tag[1..].chars().all(|c|c.is_ascii_digit()||c=='.') &&
        ["Windows-Setup.exe","Windows.msi"].iter().any(|suffix| file==format!("OpenMoneybook-{}-{}",tag,suffix))
    }).unwrap_or(false);
    if url!="https://github.com/nskaran00/FinanceAppTest" && url!="https://github.com/nskaran00/FinanceAppTest/issues" && !allowed && !installer && url!=format!("{}latest",base) { return Err("Unsupported destination".into()); }
    Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url])
        .spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn extract_trusted_origin(auth_url_base: &str) -> String {
    let default_origin = "https://nskaran00.github.io".to_string();
    let query = match auth_url_base.split_once('?') {
        Some((_, q)) => q,
        None => return default_origin,
    };
    for pair in query.split('&') {
        if let Some(raw_val) = pair.strip_prefix("redirect_uri=") {
            let decoded = percent_decode(raw_val);
            if let Some(rest) = decoded.strip_prefix("https://") {
                if let Some(host) = rest.split('/').next() {
                    if !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == ':') {
                        return format!("https://{}", host);
                    }
                }
            }
        }
    }
    default_origin
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_form_param(body: &str, key: &str) -> Option<String> {
    let prefix = format!("{}=", key);
    for pair in body.split('&') {
        if let Some(raw) = pair.strip_prefix(&prefix) {
            return Some(percent_decode(raw));
        }
    }
    None
}

fn read_http_request(stream: &mut std::net::TcpStream, max_bytes: usize) -> Vec<u8> {
    let mut data: Vec<u8> = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                data.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let end = pos + 4;
                        header_end = Some(end);
                        let hdr_str = String::from_utf8_lossy(&data[..end]);
                        for line in hdr_str.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse::<usize>().unwrap_or(0).min(max_bytes);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if data.len() >= end + content_length {
                        break;
                    }
                }
                if data.len() >= max_bytes {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    data
}

#[tauri::command]
async fn start_windows_oauth(auth_url_base: String, nonce: String) -> Result<String, String> {
    if !auth_url_base.starts_with("https://accounts.google.com/o/oauth2/v2/auth") {
        return Err("Invalid OAuth authorization URL.".to_string());
    }
    if nonce.is_empty() || !nonce.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("Invalid OAuth nonce.".to_string());
    }

    let allowed_origin = extract_trusted_origin(&auth_url_base);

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

        let cors_headers = format!(
            "Access-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\n",
            allowed_origin
        );

        let deadline = Instant::now() + Duration::from_secs(180);
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let raw = read_http_request(&mut stream, 32768);
                    let req = String::from_utf8_lossy(&raw);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path_part = parts.next().unwrap_or("");

                    if method == "OPTIONS" && path_part == "/callback" {
                        let resp = format!(
                            "HTTP/1.1 204 No Content\r\n{}Content-Length: 0\r\nConnection: close\r\n\r\n",
                            cors_headers
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                        continue;
                    }

                    if method == "POST" && path_part == "/callback" {
                        let body = req.split_once("\r\n\r\n").map(|(_, b)| b.trim()).unwrap_or("");
                        let received_state = extract_form_param(body, "state").unwrap_or_default();
                        if received_state == state_val {
                            let ok_body = "{\"ok\":true}";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                cors_headers,
                                ok_body.len(),
                                ok_body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            let _ = stream.flush();
                            return Ok(format!("/callback?{}", body));
                        } else {
                            let err_body = "{\"error\":\"state_mismatch\"}";
                            let resp = format!(
                                "HTTP/1.1 403 Forbidden\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                cors_headers,
                                err_body.len(),
                                err_body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            let _ = stream.flush();
                            continue;
                        }
                    }

                    let reject_body = "Method not allowed";
                    let resp = format!(
                        "HTTP/1.1 405 Method Not Allowed\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                        cors_headers,
                        reject_body.len(),
                        reject_body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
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

#[tauri::command]
fn session_vault(value: Option<String>) -> Result<String, String> {
    let entry = keyring::Entry::new("org.openmoneybook.desktop", "sheet-session-v1")
        .map_err(|_| "Windows credential store unavailable")?;
    match value {
        Some(v) if v.is_empty() => match entry.delete_credential() {
            Ok(_) | Err(keyring::Error::NoEntry) => Ok(String::new()),
            Err(_) => Err("Could not clear saved connection".into()),
        },
        Some(v) => entry.set_password(&v).map(|_| String::new()).map_err(|_| "Could not save connection".into()),
        None => match entry.get_password() {
            Ok(s) => Ok(s),
            Err(keyring::Error::NoEntry) => Ok(String::new()),
            Err(_) => Err("Could not read connection".into()),
        },
    }
}

#[tauri::command]
async fn save_json(json: String) -> Result<(), String> {
    let file = rfd::AsyncFileDialog::new().set_file_name("OpenMoneybook.json")
        .add_filter("JSON", &["json"]).save_file().await.ok_or("Backup cancelled")?;
    file.write(json.as_bytes()).await.map_err(|_| "Backup could not be saved".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![start_windows_oauth, installation_info, open_moneybook_page, session_vault, save_json])
        .run(tauri::generate_context!())
        .expect("error while running OpenMoneybook desktop application");
}
"""

import re
repository=os.getenv("GITHUB_REPOSITORY","")
if re.fullmatch(r"[\w.-]+/[\w.-]+",repository):
    LIB_RS=LIB_RS.replace("nskaran00/FinanceAppTest",repository)
from pathlib import Path
desktop=os.getenv("OMB_WINDOWS_CLIENT_ID","")
if desktop:
    if not re.fullmatch(r"[a-zA-Z0-9-]+[.]apps[.]googleusercontent[.]com",desktop):raise ValueError("Invalid desktop client")
    LIB_RS=LIB_RS.replace("generate_handler![","generate_handler![renew_google, ")+Path("scripts/desktop_auth.rs").read_text().replace("__DESKTOP_ID__",desktop)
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

from pathlib import Path
cargo = Path("src-tauri/Cargo.toml")
manifest = cargo.read_text(encoding="utf-8")
if "keyring =" not in manifest:
    cargo.write_text(manifest.replace("[dependencies]", '[dependencies]\nkeyring = { version = "=3.6.3", features = ["windows-native"] }\nrfd = "=0.15.4"'), encoding="utf-8")

if desktop:
    deps='[dependencies]\nreqwest = {version="0.12",features=["blocking","json"]}\nsha2="0.10"\nbase64="0.22"\nrand="0.8"'
    current=cargo.read_text(encoding='utf8')
    if 'reqwest =' not in current:cargo.write_text(current.replace('[dependencies]',deps),encoding='utf8')
