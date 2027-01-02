
// Enabled only in builds configured with a public desktop client ID.
#[tauri::command]
async fn renew_google(interactive: bool, wide: bool, clear: bool) -> Result<(String,u64),String> {
    tauri::async_runtime::spawn_blocking(move || desktop_token(interactive, wide, clear))
        .await.map_err(|_|"Authorization interrupted".to_string())?
}
fn desktop_token(interactive: bool, wide: bool, clear: bool) -> Result<(String,u64),String> {
    use sha2::{Digest,Sha256};
    use base64::{Engine,engine::general_purpose::URL_SAFE_NO_PAD as enc};
    use reqwest::Url;
    let client = "__DESKTOP_ID__";
    let vault = keyring::Entry::new("org.openmoneybook.desktop", &format!("oauth-{}-{}",client,wide))
        .map_err(|_|"Windows credential store unavailable")?;
    if clear {
        return match vault.delete_credential() {
            Ok(_) | Err(keyring::Error::NoEntry) => Ok((String::new(),0)),
            _ => Err("Could not clear Google credentials".into())
        };
    }
    let mut form = vec![("client_id",client.to_owned())];
    if let Ok(value)=std::env::var("OMB_DESKTOP_CLIENT_SECRET"){form.push(("client_secret",value));}
    if interactive {
        let listener=TcpListener::bind("127.0.0.1:0").map_err(|_|"Cannot open local sign-in")?;
        listener.set_nonblocking(true).map_err(|_|"Cannot configure sign-in")?;
        let redirect=format!("http://{}/",listener.local_addr().map_err(|_|"Local address unavailable")?);
        let verifier=enc.encode(rand::random::<[u8;32]>());
        let nonce=enc.encode(rand::random::<[u8;32]>());
        let challenge=enc.encode(Sha256::digest(verifier.as_bytes()));
        let mut scope="openid email profile https://www.googleapis.com/auth/drive.file".to_owned();
        if wide {scope.push_str(" https://www.googleapis.com/auth/spreadsheets");}
        let mut url=Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
        url.query_pairs_mut().extend_pairs([
            ("client_id",client),("redirect_uri",redirect.as_str()),("response_type","code"),
            ("access_type","offline"),("scope",&scope),("prompt","consent"),("state",&nonce),
            ("code_challenge_method","S256"),("code_challenge",&challenge)]);
        Command::new("rundll32").args(["url.dll,FileProtocolHandler",url.as_str()])
            .spawn().map_err(|_|"Browser unavailable")?;
        let start=Instant::now();
        let code=loop {
            if start.elapsed()>Duration::from_secs(180){return Err("Sign-in timed out".into());}
            let Ok((mut stream,_))=listener.accept() else {std::thread::sleep(Duration::from_millis(80));continue};
            stream.set_read_timeout(Some(Duration::from_secs(2))).map_err(|_|"Callback failed")?;
            let mut bytes=[0;8192];
            let mut n=0;
            while n<bytes.len() && start.elapsed()<Duration::from_secs(180) {
                match stream.read(&mut bytes[n..]) {
                    Ok(0)|Err(_)=>break,
                    Ok(size)=>n+=size,
                }
                if bytes[..n].contains(&10){break;}
            }
            if !bytes[..n].contains(&10){continue;}
            let input=String::from_utf8_lossy(&bytes[..n]);
            let Some(path)=input.strip_prefix("GET ").and_then(|s|s.split_once(' ')).map(|p|p.0) else {continue};
            if !path.starts_with("/?"){continue;}
            let Ok(reply)=Url::parse(&format!("http://localhost{}",path)) else {continue};
            let args=reply.query_pairs().into_owned().collect::<std::collections::HashMap<_,_>>();
            if args.get("state")!=Some(&nonce){continue;}
            let _=stream.write_all(b"HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nReturn to OpenMoneybook to check sign-in.");
            break args.get("code").ok_or("Access cancelled")?.clone();
        };
        form.extend([("grant_type","authorization_code".into()),("redirect_uri",redirect),("code",code),("code_verifier",verifier)]);
    } else {
        form.extend([("grant_type","refresh_token".into()),("refresh_token",vault.get_password().map_err(|_|"Reconnect Google")?)]);
    }
    let json=reqwest::blocking::Client::builder().timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none()).build().map_err(|_|"HTTPS unavailable")?
        .post("https://oauth2.googleapis.com/token").form(&form).send()
        .and_then(|r|r.error_for_status()).and_then(|r|r.json::<serde_json::Value>())
        .map_err(|_|"Google authorization failed. Check desktop client configuration or reconnect.")?;
    let token=json["access_token"].as_str().ok_or("Google sign-in required")?;
    if let Some(refresh)=json["refresh_token"].as_str(){
        vault.set_password(refresh).map_err(|_|"Windows could not store the Google session")?;
    }else if interactive{return Err("Google did not authorize offline access".into());}
    Ok((token.to_owned(),json["expires_in"].as_u64().unwrap_or(3600)))
}
