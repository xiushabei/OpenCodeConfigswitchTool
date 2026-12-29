use std::path::{Component, Path, PathBuf};

use crate::error::AppError;
use crate::model::SETTINGS_FILE;

mod xdg;

pub use xdg::{
    data_root_in, default_settings, default_settings_in, settings_file, settings_file_in,
    xdg_settings_file_in,
};

/// Finds the project root by walking executable ancestors first, then cwd ancestors.
#[must_use]
pub fn discover_root(exe: Option<&Path>, cwd: &Path) -> Option<PathBuf> {
    if let Some(exe) = exe {
        let start = exe.parent().unwrap_or(exe);
        if let Some(root) = find_ancestor(start) {
            return Some(root);
        }
    }
    let cwd = if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(cwd)
    };
    find_ancestor(&cwd)
}

/// Locates the application root from the environment.
///
/// Linux uses the XDG data root and never falls back to the current directory. Windows keeps the
/// portable executable/cwd ancestor discovery.
///
/// # Errors
///
/// Returns [`AppError::RootNotFound`] when no root is found, or [`AppError::Io`] on Windows when
/// the current directory cannot be read.
pub fn discover_root_from_env() -> Result<PathBuf, AppError> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().ok();
        let cwd = std::env::current_dir()
            .map_err(|err| AppError::io("读取当前目录", PathBuf::from("."), err))?;
        discover_root(exe.as_deref(), &cwd).ok_or(AppError::RootNotFound)
    }
    #[cfg(not(windows))]
    {
        let xdg_data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        let home = home_dir();
        data_root_in(xdg_data.as_deref(), home.as_deref()).ok_or(AppError::RootNotFound)
    }
}

fn find_ancestor(start: &Path) -> Option<PathBuf> {
    let start = normalize(start);
    start
        .ancestors()
        .find(|dir| dir.join(SETTINGS_FILE).is_file())
        .map(Path::to_path_buf)
}

/// Resolves `.` and `..` lexically without touching the filesystem.
#[must_use]
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    let absolute = path.is_absolute();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !absolute {
                    out.push("..");
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

#[cfg(windows)]
fn comparable_components(path: &Path) -> Vec<String> {
    normalize(path)
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect()
}

#[cfg(not(windows))]
fn comparable_components(path: &Path) -> Vec<std::ffi::OsString> {
    normalize(path)
        .components()
        .map(|component| component.as_os_str().to_os_string())
        .collect()
}

#[must_use]
pub fn same_path(left: &Path, right: &Path) -> bool {
    comparable_components(left) == comparable_components(right)
}

#[must_use]
pub fn is_within(child: &Path, parent: &Path) -> bool {
    let child = comparable_components(child);
    let parent = comparable_components(parent);
    child.len() >= parent.len() && child[..parent.len()] == parent[..]
}

/// Returns the current user's home directory.
///
/// Windows prefers `USERPROFILE` then `HOME`. Other platforms prefer a non-empty `HOME` over
/// `USERPROFILE`, then fall back to the `USER` entry in `/etc/passwd`.
#[must_use]
pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        env_path("USERPROFILE").or_else(|| env_path("HOME"))
    }
    #[cfg(not(windows))]
    {
        env_path("HOME")
            .or_else(|| env_path("USERPROFILE"))
            .or_else(passwd_home)
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

#[cfg(not(windows))]
fn passwd_home() -> Option<PathBuf> {
    let user = std::env::var("USER").ok()?;
    if user.is_empty() {
        return None;
    }
    let contents = std::fs::read_to_string("/etc/passwd").ok()?;
    passwd_entry_home(&contents, &user).map(PathBuf::from)
}

#[cfg(not(windows))]
fn passwd_entry_home(contents: &str, user: &str) -> Option<String> {
    contents.lines().find_map(|line| {
        let mut fields = line.split(':');
        if fields.next()? != user {
            return None;
        }
        let home = fields.nth(4)?;
        if home.is_empty() {
            None
        } else {
            Some(home.to_string())
        }
    })
}

fn strip_tilde_prefix(raw: &str) -> Option<&str> {
    if let Some(rest) = raw.strip_prefix("~/") {
        Some(rest)
    } else if cfg!(windows) {
        raw.strip_prefix("~\\")
    } else {
        None
    }
}

/// Expands a leading `~/` (and `~\` on Windows) against the current user's home directory.
#[must_use]
pub fn expand_home(raw: &str) -> PathBuf {
    let Some(rest) = strip_tilde_prefix(raw) else {
        return PathBuf::from(raw);
    };
    let Some(home) = home_dir() else {
        return PathBuf::from(raw);
    };
    home.join(rest)
}

/// Resolves a configured target path; Windows-only tilde, backslash, and device rules are gated.
///
/// # Errors
///
/// Returns [`AppError::TargetPathInvalid`] when `raw` is invalid or cannot be expanded.
pub fn resolve_target(root: &Path, raw: &str) -> Result<PathBuf, AppError> {
    resolve_target_in(root, raw, home_dir().as_deref())
}

/// Resolves a configured target path; `home` is injectable so tests avoid the real profile.
///
/// # Errors
///
/// Returns [`AppError::TargetPathInvalid`] when `raw` is invalid or cannot be expanded.
pub fn resolve_target_in(root: &Path, raw: &str, home: Option<&Path>) -> Result<PathBuf, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::TargetPathInvalid {
            reason: "目标路径不能为空。".to_string(),
        });
    }
    if trimmed.ends_with('/') || (cfg!(windows) && trimmed.ends_with('\\')) {
        return Err(AppError::TargetPathInvalid {
            reason: format!("目标路径不能指向目录：{trimmed}"),
        });
    }

    let expanded = if trimmed == "~" {
        return Err(AppError::TargetPathInvalid {
            reason: "目标路径不能是用户主目录。".to_string(),
        });
    } else if let Some(rest) = strip_tilde_prefix(trimmed) {
        let home = home.ok_or_else(|| AppError::TargetPathInvalid {
            reason: "无法确定用户主目录，无法展开 ~。".to_string(),
        })?;
        home.join(rest)
    } else {
        PathBuf::from(trimmed)
    };

    let resolved = if expanded.is_absolute() {
        expanded
    } else {
        root.join(expanded)
    };
    let normalized = normalize(&resolved);
    if normalized.file_name().is_none() {
        return Err(AppError::TargetPathInvalid {
            reason: format!("目标路径缺少文件名：{raw}"),
        });
    }
    #[cfg(windows)]
    reject_windows_alias_components(&normalized)?;
    Ok(normalized)
}

/// Resolves a symlink destination to its referent before writing.
///
/// On Unix an existing symlink is updated at its referent instead of being replaced; a dangling
/// symlink is rejected. Other platforms return the path unchanged.
///
/// # Errors
///
/// Returns [`AppError`] when an existing symlink cannot be resolved.
pub fn resolve_write_target(path: &Path) -> Result<PathBuf, AppError> {
    #[cfg(unix)]
    {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                std::fs::canonicalize(path).map_err(|err| AppError::io("解析软链接目标", path, err))
            }
            _ => Ok(path.to_path_buf()),
        }
    }
    #[cfg(not(unix))]
    {
        Ok(path.to_path_buf())
    }
}

/// Rejects names Windows silently rewrites (trailing dot/space) or reserves (devices),
/// because such paths could alias an application-owned file.
#[cfg(windows)]
fn reject_windows_alias_components(path: &Path) -> Result<(), AppError> {
    for component in path.components() {
        if let Component::Normal(part) = component {
            let text = part.to_string_lossy();
            if text.ends_with('.') || text.ends_with(' ') {
                return Err(AppError::TargetPathInvalid {
                    reason: format!("目标路径包含 Windows 会改写的名称：{text}"),
                });
            }
            if is_reserved_device(&text) {
                return Err(AppError::TargetPathInvalid {
                    reason: format!("目标路径使用了 Windows 保留设备名：{text}"),
                });
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn is_reserved_device(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let numbered = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    numbered.is_some_and(|suffix| {
        suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit() && suffix != "0"
    })
}
