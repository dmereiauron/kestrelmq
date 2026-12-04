use clap::{Parser, Subcommand};
use std::fmt;
use url::Url;

pub const API_KEY_PREFIX: &str = "kmq_live_";
pub const DEFAULT_API_BASE_URL: &str = "http://localhost:3000";

#[derive(Parser, Debug)]
#[command(
    name = "kestrelmq",
    version,
    about = "KestrelMQ developer CLI for local webhook tunneling"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Stream workspace webhook events to a local HTTP endpoint over /v1/tunnel
    Listen(ListenArgs),
}

#[derive(clap::Args, Clone)]
pub struct ListenArgs {
    /// Local HTTP(S) destination URL (e.g. http://localhost:3000/webhooks)
    #[arg(long = "forward", value_name = "TARGET_URL")]
    pub forward: String,

    /// Workspace API key (kmq_live_...); falls back to KESTREL_API_KEY
    #[arg(
        long = "api-key",
        env = "KESTREL_API_KEY",
        hide_env_values = true,
        value_name = "API_KEY"
    )]
    pub api_key: Option<String>,

    /// KestrelMQ Core API base URL; falls back to KESTREL_API_URL
    #[arg(
        long = "url",
        env = "KESTREL_API_URL",
        default_value = DEFAULT_API_BASE_URL,
        value_name = "API_BASE_URL"
    )]
    pub url: String,
}

impl fmt::Debug for ListenArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ListenArgs")
            .field("forward", &self.forward)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("url", &self.url)
            .finish()
    }
}

#[derive(Clone)]
pub struct ResolvedListenConfig {
    pub forward_url: Url,
    api_key: String,
    pub ws_tunnel_url: String,
}

impl fmt::Debug for ResolvedListenConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedListenConfig")
            .field("forward_url", &self.forward_url.as_str())
            .field("api_key", &"[REDACTED]")
            .field("ws_tunnel_url", &self.ws_tunnel_url)
            .finish()
    }
}

impl ResolvedListenConfig {
    pub fn from_args(args: &ListenArgs) -> Result<Self, String> {
        let forward_url = validate_http_url(&args.forward, "--forward")?;
        let raw_key = args
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|val| !val.is_empty())
            .ok_or_else(|| {
                "Missing API key: pass --api-key <kmq_live_...> or set KESTREL_API_KEY".to_string()
            })?;

        if !raw_key.starts_with(API_KEY_PREFIX) || raw_key.len() <= API_KEY_PREFIX.len() {
            return Err(format!(
                "Invalid API key format: expected a workspace key starting with \"{API_KEY_PREFIX}\""
            ));
        }

        let ws_tunnel_url = derive_ws_tunnel_url(&args.url)?;

        Ok(Self {
            forward_url,
            api_key: raw_key.to_string(),
            ws_tunnel_url,
        })
    }

    pub fn api_key(&self) -> &str {
        &self.api_key
    }
}

pub fn validate_http_url(raw: &str, flag_name: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{flag_name} must not be empty"));
    }

    let parsed = Url::parse(trimmed)
        .map_err(|err| format!("Invalid {flag_name} URL \"{trimmed}\": {err}"))?;

    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "{flag_name} must use http:// or https:// scheme (got {}://)",
            parsed.scheme()
        ));
    }

    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(format!("{flag_name} must include a valid hostname"));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!("{flag_name} must not contain embedded credentials"));
    }

    Ok(parsed)
}

pub fn derive_ws_tunnel_url(raw_base: &str) -> Result<String, String> {
    let mut parsed = validate_http_url(raw_base, "--url")?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("--url must not contain query parameters or URL fragments".to_string());
    }

    let ws_scheme = match parsed.scheme() {
        "http" => "ws",
        "https" => "wss",
        other => {
            return Err(format!("Unsupported --url scheme: {other}"));
        }
    };

    let normalized_base_path = {
        let trimmed = parsed.path().trim_end_matches('/');
        let without_v1 = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
        without_v1.to_string()
    };

    let tunnel_path = if normalized_base_path.is_empty() {
        "/v1/tunnel".to_string()
    } else {
        format!("{normalized_base_path}/v1/tunnel")
    };

    parsed.set_path(&tunnel_path);
    let rendered = parsed.to_string();
    let rest = rendered
        .split_once("://")
        .map(|(_, tail)| tail)
        .ok_or_else(|| "Failed to normalize tunnel URL".to_string())?;

    Ok(format!("{ws_scheme}://{rest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_http_and_https_base_urls_to_ws_tunnel_endpoint() {
        assert_eq!(
            derive_ws_tunnel_url("http://localhost:3000").unwrap(),
            "ws://localhost:3000/v1/tunnel"
        );
        assert_eq!(
            derive_ws_tunnel_url("http://localhost:3000/").unwrap(),
            "ws://localhost:3000/v1/tunnel"
        );
        assert_eq!(
            derive_ws_tunnel_url("https://api.kestrelmq.com/v1").unwrap(),
            "wss://api.kestrelmq.com/v1/tunnel"
        );
        assert_eq!(
            derive_ws_tunnel_url("https://api.kestrelmq.com/v1/").unwrap(),
            "wss://api.kestrelmq.com/v1/tunnel"
        );
    }

    #[test]
    fn rejects_invalid_urls_embedded_credentials_and_bad_api_keys() {
        assert!(validate_http_url("ftp://localhost:3000", "--forward").is_err());
        assert!(validate_http_url("http://user:pass@localhost:3000/hook", "--forward").is_err());

        let missing_key = ListenArgs {
            forward: "http://localhost:3000/webhooks".to_string(),
            api_key: None,
            url: DEFAULT_API_BASE_URL.to_string(),
        };
        assert!(ResolvedListenConfig::from_args(&missing_key).is_err());

        let invalid_prefix = ListenArgs {
            forward: "http://localhost:3000/webhooks".to_string(),
            api_key: Some("sk_test_123".to_string()),
            url: DEFAULT_API_BASE_URL.to_string(),
        };
        assert!(ResolvedListenConfig::from_args(&invalid_prefix).is_err());

        let valid = ListenArgs {
            forward: "http://localhost:3000/webhooks".to_string(),
            api_key: Some("kmq_live_secret_token".to_string()),
            url: "https://core.kestrelmq.dev/v1".to_string(),
        };
        let cfg = ResolvedListenConfig::from_args(&valid).unwrap();
        assert!(!format!("{cfg:?}").contains("kmq_live_secret_token"));
    }
}
