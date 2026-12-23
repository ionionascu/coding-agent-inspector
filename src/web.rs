//! What both servers check of a request before answering it.

use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::collections::HashSet;
use std::sync::Arc;

/// `host:port` values accepted in the Host header. Checking it defeats DNS rebinding, where a
/// web page's own domain is pointed at 127.0.0.1 to read from local servers.
pub fn allowed_hosts(host: &str, allow: &[String], port: u16) -> HashSet<String> {
    let mut names = vec![
        "127.0.0.1".to_string(),
        "localhost".to_string(),
        "[::1]".to_string(),
    ];
    let bind = host.to_ascii_lowercase();
    if bind != "0.0.0.0" && bind != "::" {
        names.push(if bind.contains(':') && !bind.starts_with('[') {
            format!("[{bind}]")
        } else {
            bind
        });
    }
    let mut set: HashSet<String> = names.into_iter().map(|n| format!("{n}:{port}")).collect();
    for extra in allow {
        let e = extra.to_ascii_lowercase();
        let has_port = e.rsplit_once(':').is_some_and(|(h, p)| {
            !h.is_empty()
                && !p.is_empty()
                && p.bytes().all(|b| b.is_ascii_digit())
                && (!e.starts_with('[') || h.ends_with(']'))
        });
        set.insert(if has_port { e } else { format!("{e}:{port}") });
    }
    set
}

/// Whether a URL leads to this computer only. An IPv6 host comes in brackets; the URL parser has
/// already normalized IPv4 forms.
pub fn is_loopback(url: &reqwest::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// Installs what TLS needs before an HTTP client is built. TLS uses rustls with the ring provider
/// (see Cargo.toml), which reqwest needs installed as the process default. Installing it again is
/// a harmless error. rustls 0.23.48 deprecates ring's provider for lacking post-quantum key
/// exchange; the provider that has it, aws-lc-rs, breaks the musl build and the glibc 2.34 floor
/// of the Linux downloads.
#[allow(deprecated)]
pub fn install_tls() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub async fn check_host(
    State(allowed): State<Arc<HashSet<String>>>,
    req: Request,
    next: Next,
) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase);
    match host {
        Some(h) if allowed.contains(&h) => next.run(req).await,
        other => {
            eprintln!(
                "refused request with Host {:?} (use --allow-host to permit it)",
                other.unwrap_or_default()
            );
            (StatusCode::FORBIDDEN, "host not allowed").into_response()
        }
    }
}

/// Whether a POST that spends the API key comes from the server's own page: a browser always
/// marks a POST with its Origin, and only this page's own may ask, with a JSON body. Else the
/// answer that refuses it. It keeps other web pages out, but is no authentication: a program on
/// this computer can send any Origin.
#[allow(clippy::result_large_err)]
pub fn from_own_page(
    headers: &HeaderMap,
    origins: &HashSet<String>,
    page: &str,
) -> Result<(), Response> {
    let origin_ok = headers
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .is_some_and(|o| origins.contains(&o.to_ascii_lowercase()));
    if !origin_ok {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({"error": format!("refused: not from {page}")})),
        )
            .into_response());
    }
    let json_body = headers
        .get(header::CONTENT_TYPE)
        .and_then(|c| c.to_str().ok())
        .is_some_and(|c| {
            c.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        });
    if !json_body {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Json(json!({"error": "expected application/json"})),
        )
            .into_response());
    }
    Ok(())
}
