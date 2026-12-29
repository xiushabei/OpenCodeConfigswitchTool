use std::env;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::scan::{scan_roots, scan_roots_list, ScanOptions};
use super::types::DiscoveryResult;

const DEFAULT_RELATIVE: &str = ".local/share/opencode/opencode.db";
const CLI_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_STDOUT: usize = 64 * 1024;

static FULLSCAN: OnceLock<Mutex<Option<ScanCache>>> = OnceLock::new();

#[derive(Clone)]
struct ScanCache {
    paths: Vec<PathBuf>,
    warnings: Vec<String>,
    searched: bool,
}

/// Locates existing `opencode.db` files. The default or environment path is used first; the
/// single cached filesystem search only runs for users whose canonical paths do not exist.
#[must_use]
pub fn discover() -> DiscoveryResult {
    let mut warnings = Vec::new();
    let mut found = Vec::new();
    if let Ok(value) = env::var("OPENCODE_DB") {
        let value = value.trim().trim_matches('"');
        if !value.is_empty() {
            let expanded = crate::paths::expand_home(value);
            add_existing(&expanded, &mut found, Some(&mut warnings));
        }
    }
    if found.is_empty() {
        if let Some(path) = cli_candidate() {
            add_existing(&path, &mut found, None);
        }
    }
    if found.is_empty() {
        if let Some(path) = default_db_path() {
            add_existing(&path, &mut found, None);
        }
    }
    if !found.is_empty() {
        return DiscoveryResult {
            paths: found
                .iter()
                .map(|path| path.display().to_string())
                .collect(),
            searched_all_drives: false,
            warnings,
        };
    }

    let scan = cached_scan();
    warnings.extend(scan.warnings);
    DiscoveryResult {
        paths: scan
            .paths
            .iter()
            .map(|path| path.display().to_string())
            .collect(),
        searched_all_drives: scan.searched,
        warnings,
    }
}

fn add_existing(path: &Path, found: &mut Vec<PathBuf>, warnings: Option<&mut Vec<String>>) {
    if path.is_file() {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if !found.contains(&canonical) {
            found.push(canonical);
        }
        return;
    }
    if let Some(warnings) = warnings {
        warnings.push(format!(
            "OPENCODE_DB 指向的数据库不存在：{}",
            path.display()
        ));
    }
}

fn cli_candidate() -> Option<PathBuf> {
    let output = run_cli(CLI_TIMEOUT)?;
    let text = String::from_utf8_lossy(&output);
    for line in text.lines() {
        let candidate = line.trim().trim_matches('"');
        if candidate.is_empty() {
            continue;
        }
        let path = crate::paths::expand_home(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn run_cli(timeout: Duration) -> Option<Vec<u8>> {
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt as _;
        let mut command = Command::new("cmd");
        command
            .args(["/C", "opencode", "db", "path"])
            .creation_flags(0x0800_0000);
        command
    };
    #[cfg(target_os = "linux")]
    let command = {
        let binary = crate::models::resolve_opencode_binary()?;
        let mut command = Command::new(binary);
        command.args(["db", "path"]);
        command
    };
    run_command(command, timeout)
}

fn run_command(mut command: Command, timeout: Duration) -> Option<Vec<u8>> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let overflowed = Arc::new(AtomicBool::new(false));
    let reader_flag = Arc::clone(&overflowed);
    let reader = std::thread::spawn(move || {
        let mut data = Vec::new();
        let mut buffer = [0_u8; 4096];
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    let room = MAX_STDOUT.saturating_sub(data.len());
                    if read > room {
                        reader_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                    data.extend_from_slice(&buffer[..read]);
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        data
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
        if overflowed.load(Ordering::Relaxed) || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let data = join_bounded(reader, deadline)?;
    if status.success() && !overflowed.load(Ordering::Relaxed) {
        Some(data)
    } else {
        None
    }
}

fn join_bounded(reader: std::thread::JoinHandle<Vec<u8>>, deadline: Instant) -> Option<Vec<u8>> {
    while !reader.is_finished() {
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    reader.join().ok()
}

fn default_db_path() -> Option<PathBuf> {
    let xdg = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let home = crate::paths::home_dir();
    default_db_path_in(xdg.as_deref(), home.as_deref(), cfg!(target_os = "linux"))
}

fn default_db_path_in(
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
    is_linux: bool,
) -> Option<PathBuf> {
    if is_linux {
        if let Some(xdg) =
            xdg_data_home.filter(|dir| dir.is_absolute() && !dir.as_os_str().is_empty())
        {
            return Some(xdg.join("opencode").join("opencode.db"));
        }
    }
    home.map(|dir| dir.join(DEFAULT_RELATIVE))
}

fn cached_scan() -> ScanCache {
    let cell = FULLSCAN.get_or_init(|| Mutex::new(None));
    let Ok(mut guard) = cell.lock() else {
        return scan_filesystem();
    };
    if let Some(cache) = guard.as_ref() {
        return cache.clone();
    }
    let cache = scan_filesystem();
    *guard = Some(cache.clone());
    cache
}

fn scan_filesystem() -> ScanCache {
    let roots = scan_roots_list();
    let searched = !roots.is_empty();
    let outcome = scan_roots(&roots, &ScanOptions::default());
    let mut warnings = Vec::new();
    let inaccessible = outcome.inaccessible;
    if inaccessible > 0 {
        warnings.push(format!(
            "扫描时有 {inaccessible} 个目录项无法访问，已跳过。"
        ));
    }
    if outcome.capped {
        warnings.push("扫描达到上限，可能未返回全部 opencode.db。".to_string());
    }
    if outcome.paths.is_empty() {
        warnings.push("未找到 opencode.db，请手动选择数据库路径。".to_string());
    }
    ScanCache {
        paths: outcome.paths,
        warnings,
        searched,
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::default_db_path_in;

    fn home_default() -> PathBuf {
        PathBuf::from("/home/alice/.local/share/opencode/opencode.db")
    }

    fn absolute_xdg() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(r"C:\xdg\data")
        } else {
            PathBuf::from("/xdg/data")
        }
    }

    #[test]
    fn linux_default_db_path_uses_xdg_or_home_fallback() {
        let home = Some(Path::new("/home/alice"));
        let xdg = absolute_xdg();
        assert_eq!(
            default_db_path_in(Some(xdg.as_path()), home, true),
            Some(xdg.join("opencode/opencode.db"))
        );
        let expected_home = home_default();
        for bad_xdg in [Some(Path::new("relative/xdg")), Some(Path::new("")), None] {
            assert_eq!(
                default_db_path_in(bad_xdg, home, true),
                Some(expected_home.clone())
            );
        }
        assert_eq!(default_db_path_in(None, None, true), None);
    }

    #[test]
    fn non_linux_default_db_path_ignores_xdg() {
        let home = Some(Path::new("/home/alice"));
        let xdg = absolute_xdg();
        assert_eq!(
            default_db_path_in(Some(xdg.as_path()), home, false),
            Some(home_default())
        );
        assert_eq!(default_db_path_in(None, None, false), None);
    }
}
