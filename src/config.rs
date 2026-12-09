use std::env;
use std::path::PathBuf;

use crate::model::Settings;

pub const DEFAULT_RUNTIME_HOST: &str = "127.0.0.1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimePaths {
    pub data_dir: PathBuf,
    pub database_path: PathBuf,
}

pub fn resolve_runtime_paths() -> RuntimePaths {
    let data_dir = resolve_data_dir();
    let database_path = data_dir.join("vscope.sqlite");
    RuntimePaths {
        data_dir,
        database_path,
    }
}

pub fn runtime_server_port(port_override: Option<u16>, settings: &Settings) -> u16 {
    port_override.unwrap_or(settings.network.port)
}

fn resolve_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home_dir()
            .join("Library")
            .join("Application Support")
            .join("vscope")
    }
    #[cfg(target_os = "windows")]
    {
        let base = env::var_os("APPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData").join("Roaming"));
        base.join("vscope")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let base = env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".local").join("share"));
        base.join("vscope")
    }
}

fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}
