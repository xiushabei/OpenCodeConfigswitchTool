use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use super::cli::candidate_dirs_in;
#[cfg(windows)]
use super::cli::comspec;
#[cfg(any(windows, unix))]
use super::cli::{resolve_in, Executable};
#[cfg(windows)]
use super::process::{run, Outcome};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(name: &str) -> Self {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-work");
        fs::create_dir_all(&base).expect("create test-work directory");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        let path = base.join(format!("{name}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&path).expect("create test root");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn candidate_dirs_keep_path_order_skip_empty_and_dedup() {
    let root = TempDir::new("cli-path-dirs");
    let alpha = root.path().join("alpha");
    let beta = root.path().join("beta");
    let separator = OsStr::new(if cfg!(windows) { ";" } else { ":" });
    let mut raw_path = alpha.as_os_str().to_os_string();
    raw_path.push(separator);
    raw_path.push(separator);
    raw_path.push(beta.as_os_str());
    raw_path.push(separator);
    raw_path.push(alpha.as_os_str());

    let dirs = candidate_dirs_in(Some(&raw_path), None, false);
    assert_eq!(dirs, vec![alpha, beta]);
    assert_eq!(candidate_dirs_in(None, None, false), Vec::<PathBuf>::new());
}

#[test]
fn candidate_dirs_linux_fallback_order_and_exclusion() {
    let home = Path::new("/home/opencode-test");
    let open_code_bin = home.join(".opencode/bin");
    let local_bin = home.join(".local/bin");
    let bun_bin = home.join(".bun/bin");

    assert_eq!(
        candidate_dirs_in(None, Some(home), true),
        vec![open_code_bin.clone(), local_bin.clone(), bun_bin.clone()]
    );
    assert_eq!(
        candidate_dirs_in(None, Some(home), false),
        Vec::<PathBuf>::new()
    );
    assert_eq!(
        candidate_dirs_in(None, Some(Path::new("")), true),
        Vec::<PathBuf>::new()
    );

    let extra = PathBuf::from("/usr/local/bin");
    let path_var = std::env::join_paths([extra.as_os_str(), local_bin.as_os_str()])
        .expect("join test path entries");
    assert_eq!(
        candidate_dirs_in(Some(&path_var), Some(home), true),
        vec![extra, local_bin, open_code_bin, bun_bin]
    );
}

#[cfg(windows)]
#[test]
fn resolves_npm_installed_executable_before_wrapper() {
    let root = TempDir::new("cli-resolve");
    let bin = root.path().join("node_modules/opencode-ai/bin");
    fs::create_dir_all(&bin).expect("create npm layout");
    fs::write(root.path().join("opencode.cmd"), "@echo off\r\n").expect("write wrapper");
    let executable = bin.join("opencode.exe");
    fs::write(&executable, b"fake exe").expect("write npm executable");

    let resolved = resolve_in(&[root.path().to_path_buf()]).expect("resolve npm executable");
    match resolved {
        Executable::Direct(path) => assert_eq!(path, executable),
        Executable::Script { .. } => panic!("expected direct executable"),
    }
}

#[cfg(unix)]
#[test]
fn unix_direct_candidate_requires_executable_bit() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = TempDir::new("cli-unix-exec");
    let plain_dir = root.path().join("plain");
    let runnable_dir = root.path().join("runnable");
    let link_dir = root.path().join("links");
    fs::create_dir_all(&plain_dir).expect("create plain dir");
    fs::create_dir_all(&runnable_dir).expect("create runnable dir");
    fs::create_dir_all(&link_dir).expect("create link dir");

    let plain_script = plain_dir.join("opencode");
    let runnable_script = runnable_dir.join("opencode");
    fs::write(&plain_script, b"#!/bin/sh\n").expect("write plain script");
    fs::write(&runnable_script, b"#!/bin/sh\n").expect("write runnable script");
    fs::set_permissions(&plain_script, fs::Permissions::from_mode(0o644)).expect("chmod plain");
    fs::set_permissions(&runnable_script, fs::Permissions::from_mode(0o755))
        .expect("chmod runnable");

    let plain_dirs = vec![plain_dir.clone()];
    assert_eq!(super::cli::find_direct(&plain_dirs), None);

    let search_dirs = vec![plain_dir, runnable_dir.clone()];
    let resolved = resolve_in(&search_dirs).expect("resolve executable");
    let Executable::Direct(path) = resolved;
    assert_eq!(path, runnable_script);

    let linked = link_dir.join("opencode");
    symlink(&runnable_script, &linked).expect("create symlink to executable");
    let link_dirs = vec![link_dir];
    assert_eq!(super::cli::find_direct(&link_dirs), Some(linked));
}

#[cfg(target_os = "linux")]
#[test]
fn linux_resolve_opencode_binary_in_uses_fallbacks_and_prefers_opencode_bin() {
    use std::os::unix::fs::PermissionsExt;

    let write_executable = |dir: &Path| -> PathBuf {
        fs::create_dir_all(dir).expect("create bin dir");
        let file = dir.join("opencode");
        fs::write(&file, b"#!/bin/sh\n").expect("write binary");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).expect("chmod binary");
        file
    };

    let home = TempDir::new("cli-linux-home");
    let unrelated = TempDir::new("cli-linux-unrelated-path");
    let opencode_dir = home.path().join(".opencode/bin");
    let local_dir = home.path().join(".local/bin");
    let path_arg = Some(unrelated.path().as_os_str());

    let opencode_file = write_executable(&opencode_dir);
    assert_eq!(
        super::resolve_opencode_binary_in(path_arg, Some(home.path())),
        Some(opencode_file.clone())
    );

    let local_file = write_executable(&local_dir);
    assert_eq!(
        super::resolve_opencode_binary_in(path_arg, Some(home.path())),
        Some(opencode_file)
    );

    fs::remove_file(opencode_dir.join("opencode")).expect("remove opencode bin entry");
    assert_eq!(
        super::resolve_opencode_binary_in(path_arg, Some(home.path())),
        Some(local_file)
    );

    let path_file = write_executable(unrelated.path());
    assert_eq!(
        super::resolve_opencode_binary_in(path_arg, Some(home.path())),
        Some(path_file)
    );
}

#[cfg(windows)]
#[test]
fn falls_back_to_comspec_for_npm_wrapper() {
    let root = TempDir::new("cli-wrapper");
    let script = root.path().join("opencode.cmd");
    fs::write(&script, "@echo off\r\n").expect("write wrapper");

    let resolved = resolve_in(&[root.path().to_path_buf()]).expect("resolve wrapper");
    match resolved {
        Executable::Script {
            comspec,
            script: resolved,
        } => {
            assert_eq!(resolved, script);
            assert_eq!(
                comspec.file_name().and_then(|name| name.to_str()),
                Some("cmd.exe")
            );
        }
        Executable::Direct(path) => panic!("expected wrapper, got {}", path.display()),
    }
}

#[cfg(windows)]
#[test]
fn runs_wrapper_with_fixed_args_environment_and_cwd() {
    let root = TempDir::new("cli-run");
    let script = root.path().join("opencode.cmd");
    fs::write(
        &script,
        "@echo off\r\necho cwd=%CD%\r\necho config=%OPENCODE_CONFIG%\r\necho args=%1 %2\r\necho alpha/one\r\necho beta/two/three\r\n",
    )
    .expect("write wrapper");
    let config = root.path().join("opencode.json");
    fs::write(&config, "{}").expect("write config");

    let spec = Executable::Script {
        comspec: comspec(),
        script,
    };
    let output = run(
        &spec,
        root.path(),
        &config,
        &["models", "--refresh"],
        Duration::from_secs(30),
    )
    .expect("run wrapper");

    assert!(
        matches!(output.outcome, Outcome::Completed { success: true }),
        "wrapper failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).expect("utf-8 output");
    let lower = text.to_lowercase();
    assert!(lower.contains(&format!(
        "cwd={}",
        root.path().display().to_string().to_lowercase()
    )));
    assert!(lower.contains(&format!(
        "config={}",
        config.display().to_string().to_lowercase()
    )));
    assert!(text.contains("args=models --refresh"));
    assert!(text.contains("alpha/one"));
    assert!(text.contains("beta/two/three"));
}
