use std::fs;
use std::io;
use std::path::Path;

use super::error::{ChatError, ChatResult};

pub(super) fn opencode_running() -> ChatResult<bool> {
    scan_proc(Path::new("/proc"), std::process::id())
}

fn scan_proc(proc_root: &Path, self_pid: u32) -> ChatResult<bool> {
    let entries = fs::read_dir(proc_root).map_err(|err| {
        blocked(format!(
            "无法读取进程目录 {}：{err}，已按 OpenCode 运行中处理。",
            proc_root.display()
        ))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| blocked(format!("读取进程目录项失败：{err}")))?;
        let file_name = entry.file_name();
        let Some(pid_text) = file_name.to_str() else {
            continue;
        };
        let Ok(pid) = pid_text.parse::<u32>() else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        let directory = entry.path();
        let comm = match fs::read(directory.join("comm")) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(blocked(format!(
                    "无法读取进程 {pid} 的 comm：{err}，已按 OpenCode 运行中处理。"
                )));
            }
        };
        let comm_text = String::from_utf8_lossy(&comm);
        let comm_name = comm_text.trim();
        if comm_name == "opencode" || comm_name.starts_with("opencode-") {
            return Ok(true);
        }
        if is_interpreter_comm(comm_name) {
            let cmdline = match fs::read(directory.join("cmdline")) {
                Ok(bytes) => bytes,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => {
                    return Err(blocked(format!(
                        "无法读取进程 {pid} 的 cmdline：{err}，已按 OpenCode 运行中处理。"
                    )));
                }
            };
            if is_opencode_cmdline(&cmdline) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn blocked(reason: String) -> ChatError {
    ChatError::Blocked { reason }
}

fn is_interpreter_comm(comm: &str) -> bool {
    matches!(comm, "node" | "bun" | "sh" | "bash" | "dash" | "zsh")
}

fn is_opencode_cmdline(cmdline: &[u8]) -> bool {
    cmdline
        .split(|byte| *byte == 0)
        .filter(|arg| !arg.is_empty())
        .skip(1)
        .filter(|arg| !arg.starts_with(b"-"))
        .any(|arg| {
            let lossy = String::from_utf8_lossy(arg);
            Path::new(lossy.as_ref())
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    matches!(
                        name,
                        "opencode" | "opencode.js" | "opencode.mjs" | "opencode.cjs"
                    )
                })
        })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{is_interpreter_comm, is_opencode_cmdline, scan_proc};
    use crate::chat::ChatError;

    struct FixtureDir {
        path: PathBuf,
    }

    impl FixtureDir {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |duration| duration.as_nanos());
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("target/test-work")
                .join(format!("proc-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&path).expect("create fixture dir");
            Self { path }
        }

        fn write_process(&self, pid: u32, comm: &str, cmdline: Option<&[u8]>) {
            let directory = self.path.join(pid.to_string());
            fs::create_dir_all(&directory).expect("create pid dir");
            fs::write(directory.join("comm"), format!("{comm}\n")).expect("write comm");
            if let Some(cmdline) = cmdline {
                fs::write(directory.join("cmdline"), cmdline).expect("write cmdline");
            }
        }
    }

    impl Drop for FixtureDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn empty_proc_root_is_not_running() {
        let fixture = FixtureDir::new("empty");
        assert!(!scan_proc(&fixture.path, 9999).expect("scan empty proc root"));
    }

    #[test]
    fn native_comm_detected() {
        let fixture = FixtureDir::new("native");
        fixture.write_process(1001, "opencode", None);
        assert!(scan_proc(&fixture.path, 9999).expect("scan native comm"));
    }

    #[test]
    fn truncated_desktop_comm_detected() {
        let fixture = FixtureDir::new("desktop");
        fixture.write_process(1002, "opencode-deskto", None);
        assert!(scan_proc(&fixture.path, 9999).expect("scan desktop comm"));
    }

    #[test]
    fn self_pid_and_non_numeric_dirs_excluded() {
        let fixture = FixtureDir::new("self-pid");
        fixture.write_process(4242, "opencode", None);
        assert!(!scan_proc(&fixture.path, 4242).expect("scan self pid"));

        let self_dir = fixture.path.join("self");
        fs::create_dir_all(&self_dir).expect("create non-numeric dir");
        fs::write(self_dir.join("comm"), "opencode\n").expect("write non-numeric comm");
        assert!(!scan_proc(&fixture.path, 4242).expect("scan non-numeric dir"));
    }

    #[test]
    fn node_running_opencode_detected() {
        let fixture = FixtureDir::new("node");
        fixture.write_process(
            1003,
            "node",
            Some(b"node\0/home/x/.opencode/bin/opencode\0models\0"),
        );
        assert!(scan_proc(&fixture.path, 9999).expect("scan node opencode"));
    }

    #[test]
    fn unrelated_repo_path_substring_not_matched() {
        let fixture = FixtureDir::new("substring");
        fixture.write_process(
            1004,
            "node",
            Some(b"node\0/work/OpenCodeConfigswitchTool/dist/main.js\0"),
        );
        assert!(!scan_proc(&fixture.path, 9999).expect("scan substring path"));
    }

    #[test]
    fn bash_script_argument_detected() {
        let fixture = FixtureDir::new("bash");
        fixture.write_process(
            1005,
            "bash",
            Some(b"bash\0--noprofile\0/home/x/.opencode/bin/opencode\0"),
        );
        assert!(scan_proc(&fixture.path, 9999).expect("scan bash script"));
    }

    #[test]
    fn missing_comm_and_cmdline_not_found_skipped() {
        let fixture = FixtureDir::new("missing");
        let exited_dir = fixture.path.join("1006");
        fs::create_dir_all(&exited_dir).expect("create exited pid dir");
        fixture.write_process(1007, "node", None);
        assert!(!scan_proc(&fixture.path, 9999).expect("scan missing files"));
    }

    #[test]
    fn unreadable_comm_fails_closed() {
        let fixture = FixtureDir::new("unreadable");
        fs::create_dir_all(fixture.path.join("1008/comm")).expect("create comm directory");
        assert!(matches!(
            scan_proc(&fixture.path, 9999),
            Err(ChatError::Blocked { .. })
        ));
    }

    #[test]
    fn unreadable_proc_root_fails_closed() {
        let fixture = FixtureDir::new("no-root");
        assert!(matches!(
            scan_proc(&fixture.path.join("does-not-exist"), 9999),
            Err(ChatError::Blocked { .. })
        ));
    }

    #[test]
    fn cmdline_helpers_match_basenames_only() {
        for comm in ["node", "bun", "sh", "bash", "dash", "zsh"] {
            assert!(is_interpreter_comm(comm));
        }
        assert!(!is_interpreter_comm("OpenCode"));
        assert!(is_opencode_cmdline(b"node\0/app/opencode.js\0"));
        assert!(is_opencode_cmdline(b"bun\0--flag\0/app/opencode.mjs\0"));
        assert!(is_opencode_cmdline(b"bun\0/app/opencode.cjs\0"));
        assert!(is_opencode_cmdline(b"sh\0/tmp/\xff/opencode\0"));
        assert!(!is_opencode_cmdline(
            b"node\0/work/OpenCodeConfigswitchTool/opencode-extra.js\0"
        ));
        assert!(!is_opencode_cmdline(b"opencode\0--version\0"));
    }
}
