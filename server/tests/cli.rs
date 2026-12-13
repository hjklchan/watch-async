use std::{
    fs,
    path::PathBuf,
    process::{Command, Output},
};
use watch_sync_server::config::Config;

const ORIGIN: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const OTHER: &str = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct TestConfig(PathBuf);

impl TestConfig {
    fn new(source: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("watch-sync-cli-{:016x}", getrandom::u64().unwrap()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("test config.toml");
        fs::write(&path, source).unwrap();
        Self(path)
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_watch-sync-server"));
        command.args(args).arg("--config").arg(&self.0);
        command
    }

    fn run(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    fn read(&self) -> String {
        fs::read_to_string(&self.0).unwrap()
    }
}

impl Drop for TestConfig {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.with_file_name("test config.toml.lock"));
        let _ = fs::remove_file(&self.0);
        let _ = fs::remove_dir(self.0.parent().unwrap());
    }
}

fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn config_commands_validate_and_preserve_existing_settings() {
    let config = TestConfig::new(
        "# WatchSync instance\nlisten = '127.0.0.1:8787' # proxy upstream\nmax_rooms = 25\n",
    );
    let changed = stdout(config.run(&["config", "allowed-origins", "add", ORIGIN]));
    assert!(changed.contains("Restart the server"));
    let before = config.read();
    stdout(config.run(&["config", "allowed-origins", "add", ORIGIN]));
    assert_eq!(config.read(), before);
    assert_eq!(
        stdout(config.run(&["config", "allowed-origins", "list"])).trim(),
        ORIGIN
    );

    for args in [
        [
            "config",
            "allowed-origins",
            "add",
            "https://example.com/path",
        ],
        ["config", "listen", "set", "localhost:8787"],
    ] {
        assert!(!config.run(&args).status.success());
        assert_eq!(config.read(), before);
    }

    stdout(config.run(&["config", "listen", "set", "[::1]:9797"]));
    let text = config.read();
    assert!(text.contains("# WatchSync instance"));
    assert!(text.contains("# proxy upstream"));
    let parsed = Config::from_toml(&text).unwrap();
    assert_eq!(parsed.listen.to_string(), "[::1]:9797");
    assert_eq!(parsed.max_rooms, 25);
    stdout(config.run(&["config", "allowed-origins", "del", ORIGIN]));
    assert!(stdout(config.run(&["config", "allowed-origins", "list"])).is_empty());
    stdout(config.run(&["config", "check"]));
}

#[test]
fn concurrent_config_edits_keep_both_updates() {
    let config = TestConfig::new("allowed_origins = []\n");
    let first = config
        .command(&["config", "allowed-origins", "add", ORIGIN])
        .spawn()
        .unwrap();
    let second = config
        .command(&["config", "allowed-origins", "add", OTHER])
        .spawn()
        .unwrap();
    stdout(first.wait_with_output().unwrap());
    stdout(second.wait_with_output().unwrap());
    let mut origins = Config::load_file(&config.0).unwrap().allowed_origins;
    origins.sort();
    assert_eq!(origins, [OTHER, ORIGIN]);
}

#[test]
fn serve_and_legacy_startup_use_the_selected_configuration() {
    let config = TestConfig::new("max_rooms = 0\n");
    for args in [
        &[][..],
        &["serve"][..],
        &["run"][..],
        &["config", "check"][..],
    ] {
        let output = config.run(args);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("limits must be positive"));
    }
}
