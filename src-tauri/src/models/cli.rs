use std::env;
use std::ffi::OsStr;
#[cfg(unix)]
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::AppError;

const EXE_NAME: &str = if cfg!(windows) {
    "opencode.exe"
} else {
    "opencode"
};

/// A resolved `OpenCode` entry point. Batch wrappers must run through the command interpreter.
pub(super) enum Executable {
    Direct(PathBuf),
    #[cfg(windows)]
    Script {
        comspec: PathBuf,
        script: PathBuf,
    },
}

pub(super) fn resolve_executable() -> Result<Executable, AppError> {
    let dirs = candidate_dirs_in(
        env::var_os("PATH").as_deref(),
        crate::paths::home_dir().as_deref(),
        cfg!(target_os = "linux"),
    );
    resolve_in(&dirs)
}

pub(super) fn candidate_dirs_in(
    path_var: Option<&OsStr>,
    home: Option<&Path>,
    include_linux_fallbacks: bool,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(value) = path_var {
        for path in env::split_paths(value).filter(|entry| !entry.as_os_str().is_empty()) {
            if !dirs.contains(&path) {
                dirs.push(path);
            }
        }
    }
    let fallback_home = if include_linux_fallbacks {
        home.filter(|dir| !dir.as_os_str().is_empty())
    } else {
        None
    };
    if let Some(home) = fallback_home {
        for subdir in [".opencode/bin", ".local/bin", ".bun/bin"] {
            let candidate = home.join(subdir);
            if !dirs.contains(&candidate) {
                dirs.push(candidate);
            }
        }
    }
    dirs
}

pub(super) fn find_direct(dirs: &[PathBuf]) -> Option<PathBuf> {
    for dir in dirs {
        let candidate = dir.join(EXE_NAME);
        if is_direct_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "linux")]
pub(super) fn resolve_opencode_binary_in(
    path_var: Option<&OsStr>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    find_direct(&candidate_dirs_in(path_var, home, true))
}

fn is_direct_executable(candidate: &Path) -> bool {
    if !candidate.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(candidate)
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(super) fn resolve_in(dirs: &[PathBuf]) -> Result<Executable, AppError> {
    if let Some(candidate) = find_direct(dirs) {
        return Ok(Executable::Direct(candidate));
    }
    #[cfg(windows)]
    if let Some(executable) = resolve_npm_script(dirs) {
        return Ok(executable);
    }
    Err(AppError::CliUnavailable {
        reason: if cfg!(windows) {
            "未在 PATH 中找到 opencode.exe 或 npm 安装的 opencode.cmd。".to_string()
        } else {
            "未在 PATH 中找到 opencode。".to_string()
        },
    })
}

/// npm installs a `.cmd` wrapper next to `node_modules/opencode-ai/bin/opencode.exe`. Prefer that
/// executable; fall back to the wrapper through `ComSpec` when the package layout differs.
#[cfg(windows)]
fn resolve_npm_script(dirs: &[PathBuf]) -> Option<Executable> {
    let mut fallback = None;
    for dir in dirs {
        let script = dir.join("opencode.cmd");
        if !script.is_file() {
            continue;
        }
        let npm_exe = dir
            .join("node_modules")
            .join("opencode-ai")
            .join("bin")
            .join("opencode.exe");
        if npm_exe.is_file() {
            return Some(Executable::Direct(npm_exe));
        }
        fallback.get_or_insert(script);
    }
    fallback.map(|script| Executable::Script {
        comspec: comspec(),
        script,
    })
}

#[cfg(windows)]
pub(super) fn comspec() -> PathBuf {
    if let Some(value) = env::var_os("ComSpec") {
        let path = PathBuf::from(value);
        if path.is_absolute() && path.is_file() {
            return path;
        }
    }
    let root =
        env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let cmd = root.join("System32").join("cmd.exe");
    if cmd.is_file() {
        cmd
    } else {
        PathBuf::from("cmd.exe")
    }
}
