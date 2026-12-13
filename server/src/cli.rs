use axum::http::uri::{Authority, Scheme};
use std::{
    env,
    error::Error,
    fs::{self, File, OpenOptions},
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command, ExitCode},
};
use toml_edit::{Array, DocumentMut, Item, Value, value};
use watch_sync_server::config::Config;

const CONFIG_PATH: &str = "/etc/watch-sync/config.toml";
const SERVICE_NAME: &str = "watch-sync.service";
const HELP: &str = "WatchSync room server

Usage:
  watch-sync-server [serve|run] [--config PATH]
  watch-sync-server config check [--config PATH]
  watch-sync-server config allowed-origins list [--config PATH]
  watch-sync-server config allowed-origins add ORIGIN [--config PATH]
  watch-sync-server config allowed-origins del ORIGIN [--config PATH]
  watch-sync-server config listen set ADDRESS [--config PATH]
  watch-sync-server service <start|stop|restart|status>  (Linux with systemd)

--config overrides WATCH_SYNC_CONFIG. On Linux, config commands use
/etc/watch-sync/config.toml when neither is set. Config edits take effect
after a server restart. Running without a subcommand starts the server.";

pub fn run() -> Result<ExitCode, Box<dyn Error>> {
    let mut args = Vec::new();
    let mut config_path = None;
    let mut input = env::args_os().skip(1);
    while let Some(arg) = input.next() {
        if arg == "--help" || arg == "-h" {
            println!("{HELP}");
            return Ok(ExitCode::SUCCESS);
        }
        if arg == "--config" {
            let path = input.next().ok_or("--config requires a path")?;
            if config_path.replace(PathBuf::from(path)).is_some() {
                return Err("--config can be specified only once".into());
            }
        } else {
            args.push(
                arg.into_string()
                    .map_err(|_| "Expected a UTF-8 command or value")?,
            );
        }
    }
    let words: Vec<_> = args.iter().map(String::as_str).collect();
    match words.as_slice() {
        [] | ["serve" | "run"] => {
            let config = match config_path {
                Some(path) => Config::load_file(&path)?,
                None => Config::load()?,
            };
            super::serve(config)?;
        }
        ["config", subcommand @ ..] => {
            let path = config_path
                .or_else(|| env::var_os("WATCH_SYNC_CONFIG").map(PathBuf::from))
                .or_else(|| cfg!(target_os = "linux").then(|| PathBuf::from(CONFIG_PATH)))
                .ok_or("Specify --config PATH or set WATCH_SYNC_CONFIG")?;
            configure(&path, subcommand)?;
        }
        [
            "service",
            action @ ("start" | "stop" | "restart" | "status"),
        ] => {
            if config_path.is_some() {
                return Err("The service uses the configuration path in its systemd unit".into());
            }
            return service(action);
        }
        _ => return Err("Unknown command or arguments. See --help.".into()),
    }
    Ok(ExitCode::SUCCESS)
}

fn configure(path: &Path, command: &[&str]) -> Result<(), Box<dyn Error>> {
    match command {
        ["check"] => {
            Config::load_file(path)?;
            println!("Configuration is valid: {}", path.display());
        }
        ["allowed-origins", "list"] => {
            for origin in Config::load_file(path)?.allowed_origins {
                println!("{origin}");
            }
        }
        ["allowed-origins", action @ ("add" | "del"), origin] => {
            let add = *action == "add";
            if add {
                validate_origin(origin)?;
            }
            edit_config(path, |document| edit_origins(document, origin, add))?;
        }
        ["listen", "set", address] => {
            let address = address.parse::<SocketAddr>()?.to_string();
            edit_config(path, |document| {
                let previous = document.get("listen").and_then(Item::as_value);
                if previous.and_then(Value::as_str) == Some(address.as_str()) {
                    return Ok(false);
                }
                let mut replacement = Value::from(address);
                if let Some(previous) = previous {
                    *replacement.decor_mut() = previous.decor().clone();
                }
                document["listen"] = Item::Value(replacement);
                Ok(true)
            })?;
        }
        _ => return Err("Unknown config command or arguments. See --help.".into()),
    }
    Ok(())
}

fn validate_origin(origin: &str) -> Result<(), &'static str> {
    if let Some((scheme, authority)) = origin.split_once("://")
        && scheme.parse::<Scheme>().is_ok()
        && !authority.contains(['/', '?', '#', '@', '*'])
        && authority.parse::<Authority>().is_ok()
    {
        return Ok(());
    }
    Err("Expected an exact origin such as chrome-extension://<extension-id>")
}

fn edit_origins(
    document: &mut DocumentMut,
    origin: &str,
    add: bool,
) -> Result<bool, Box<dyn Error>> {
    if !document.contains_key("allowed_origins") {
        if !add {
            return Ok(false);
        }
        document["allowed_origins"] = value(Array::new());
    }
    let origins = document["allowed_origins"]
        .as_array_mut()
        .ok_or("allowed_origins must be an array")?;
    if add {
        if origins.iter().any(|entry| entry.as_str() == Some(origin)) {
            return Ok(false);
        }
        origins.push(origin);
        Ok(true)
    } else {
        let len = origins.len();
        origins.retain(|entry| entry.as_str() != Some(origin));
        Ok(origins.len() != len)
    }
}

fn edit_config(
    path: &Path,
    edit: impl FnOnce(&mut DocumentMut) -> Result<bool, Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let path = path
        .canonicalize()
        .map_err(|error| format!("Could not open {}: {error}", path.display()))?;
    let mut lock_name = path
        .file_name()
        .ok_or("Expected a configuration file")?
        .to_os_string();
    lock_name.push(".lock");
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_file_name(lock_name))?;
    lock.lock()?;
    let mut document: DocumentMut = fs::read_to_string(&path)?.parse()?;
    let changed = edit(&mut document)?;
    let updated = document.to_string();
    Config::from_toml(&updated)?;
    if changed {
        replace_config(&path, &updated)?;
        println!(
            "Updated {}. Restart the server to apply changes.",
            path.display()
        );
    } else {
        println!("Configuration is already up to date.");
    }
    Ok(())
}

fn replace_config(path: &Path, content: &str) -> Result<(), Box<dyn Error>> {
    let suffix = getrandom::u64()
        .map_err(|error| format!("Could not create a temporary file name: {error}"))?;
    let temp = path.with_file_name(format!(".watch-sync-{suffix:016x}.tmp"));
    let permissions = fs::metadata(path)?.permissions();
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let written = file
        .write_all(content.as_bytes())
        .and_then(|()| file.set_permissions(permissions))
        .and_then(|()| file.sync_all());
    drop(file);
    let result = written.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    Ok(result?)
}

fn service(action: &str) -> Result<ExitCode, Box<dyn Error>> {
    if !cfg!(target_os = "linux") {
        return Err("service commands require Linux with systemd".into());
    }
    let status = Command::new("systemctl")
        .args(["--no-pager", action, SERVICE_NAME])
        .status()
        .map_err(|error| format!("Could not run systemctl: {error}"))?;
    Ok(status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .map_or(ExitCode::FAILURE, ExitCode::from))
}
