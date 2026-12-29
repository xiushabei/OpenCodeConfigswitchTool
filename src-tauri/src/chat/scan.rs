use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

const MAX_RESULTS: usize = 20;
const MAX_ENTRIES: usize = 250_000;
const MAX_DEPTH: usize = 12;

pub(super) struct ScanOptions {
    max_depth: usize,
    max_entries: usize,
    max_results: usize,
    skip_names: Vec<String>,
    prune_root_names: Vec<String>,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            max_depth: MAX_DEPTH,
            max_entries: MAX_ENTRIES,
            max_results: MAX_RESULTS,
            skip_names: default_skip_names(),
            prune_root_names: default_prune_root_names(),
        }
    }
}

pub(super) struct ScanOutcome {
    pub(super) paths: Vec<PathBuf>,
    pub(super) inaccessible: usize,
    pub(super) capped: bool,
}

pub(super) fn scan_roots(roots: &[PathBuf], options: &ScanOptions) -> ScanOutcome {
    let mut outcome = ScanOutcome {
        paths: Vec::new(),
        inaccessible: 0,
        capped: false,
    };
    let mut seen = HashSet::new();
    let mut entries = 0_usize;

    'roots: for root in roots {
        let mut stack = vec![(root.clone(), 0_usize)];
        while let Some((directory, depth)) = stack.pop() {
            let Ok(read) = fs::read_dir(&directory) else {
                outcome.inaccessible += 1;
                continue;
            };
            for entry in read {
                if entries >= options.max_entries || outcome.paths.len() >= options.max_results {
                    outcome.capped = true;
                    break 'roots;
                }
                entries += 1;
                let Ok(entry) = entry else {
                    outcome.inaccessible += 1;
                    continue;
                };
                let Ok(file_type) = entry.file_type() else {
                    outcome.inaccessible += 1;
                    continue;
                };
                if file_type.is_symlink() || is_reparse(&entry) {
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if file_type.is_dir() {
                    let lower = name.to_ascii_lowercase();
                    let skipped = options.skip_names.iter().any(|skip| skip == &lower)
                        || (depth == 0
                            && options.prune_root_names.iter().any(|skip| skip == &lower));
                    if depth < options.max_depth && !skipped {
                        stack.push((entry.path(), depth + 1));
                    }
                } else if file_type.is_file() && name.eq_ignore_ascii_case("opencode.db") {
                    let path = entry.path();
                    let canonical = path.canonicalize().unwrap_or(path);
                    if seen.insert(canonical.clone()) {
                        outcome.paths.push(canonical);
                    }
                }
            }
        }
    }
    outcome
}

#[cfg(windows)]
pub(super) fn scan_roots_list() -> Vec<PathBuf> {
    (b'A'..=b'Z')
        .map(|letter| PathBuf::from(format!("{}:\\", char::from(letter))))
        .filter(|root| root.is_dir())
        .collect()
}

#[cfg(target_os = "linux")]
pub(super) fn scan_roots_list() -> Vec<PathBuf> {
    let root = PathBuf::from("/");
    if root.is_dir() {
        vec![root]
    } else {
        Vec::new()
    }
}

#[cfg(windows)]
fn default_skip_names() -> Vec<String> {
    [
        "windows",
        "$recycle.bin",
        "system volume information",
        "recovery",
        "perflogs",
        "node_modules",
        ".git",
        "target",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

#[cfg(target_os = "linux")]
fn default_skip_names() -> Vec<String> {
    ["node_modules", ".git", "target", "lost+found"]
        .into_iter()
        .map(String::from)
        .collect()
}

#[cfg(windows)]
fn default_prune_root_names() -> Vec<String> {
    Vec::new()
}

#[cfg(target_os = "linux")]
fn default_prune_root_names() -> Vec<String> {
    ["proc", "sys", "dev", "run"]
        .into_iter()
        .map(String::from)
        .collect()
}

#[cfg(windows)]
fn is_reparse(entry: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt as _;
    const REPARSE_POINT: u32 = 0x0400;
    if let Ok(metadata) = entry.metadata() {
        return metadata.file_attributes() & REPARSE_POINT != 0;
    }
    false
}

#[cfg(not(windows))]
const fn is_reparse(_entry: &fs::DirEntry) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{scan_roots, ScanOptions};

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
                .join(format!("scan-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&path).expect("create fixture dir");
            Self { path }
        }
    }

    impl Drop for FixtureDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn create_db(path: &Path) {
        fs::create_dir_all(path.parent().expect("db parent")).expect("create db parent");
        fs::write(path, b"fixture").expect("write db file");
    }

    fn options() -> ScanOptions {
        ScanOptions {
            max_depth: 12,
            max_entries: 10_000,
            max_results: 20,
            skip_names: Vec::new(),
            prune_root_names: Vec::new(),
        }
    }

    #[test]
    fn finds_nested_databases() {
        let fixture = FixtureDir::new("nested");
        create_db(
            &fixture
                .path
                .join("home/x/.local/share/opencode/opencode.db"),
        );
        create_db(&fixture.path.join("data/opencode.db"));
        create_db(&fixture.path.join("data/other.db"));

        let outcome = scan_roots(std::slice::from_ref(&fixture.path), &options());
        assert_eq!(outcome.paths.len(), 2);
        assert_eq!(outcome.inaccessible, 0);
        assert!(!outcome.capped);
    }

    #[test]
    fn prunes_only_root_level_directories() {
        let fixture = FixtureDir::new("prune-root");
        let pruned_db = fixture.path.join("proc/opencode.db");
        let nested_db = fixture.path.join("usr/lib/proc/opencode.db");
        let home_db = fixture.path.join("home/x/opencode.db");
        create_db(&pruned_db);
        create_db(&nested_db);
        create_db(&home_db);

        let mut opts = options();
        opts.prune_root_names = vec!["proc".to_string()];
        let outcome = scan_roots(std::slice::from_ref(&fixture.path), &opts);
        let nested_canon = nested_db.canonicalize().expect("canonical nested");
        let home_canon = home_db.canonicalize().expect("canonical home");
        let pruned_canon = pruned_db.canonicalize().expect("canonical pruned");

        assert_eq!(outcome.paths.len(), 2);
        assert!(outcome.paths.contains(&nested_canon));
        assert!(outcome.paths.contains(&home_canon));
        assert!(!outcome.paths.contains(&pruned_canon));
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_directories_and_files() {
        use std::os::unix::fs::symlink;

        let fixture = FixtureDir::new("symlink");
        let real_dir = fixture.path.join("real");
        create_db(&real_dir.join("opencode.db"));
        let scan_root = fixture.path.join("scan");
        fs::create_dir_all(&scan_root).expect("create scan root");
        symlink(&real_dir, scan_root.join("linked-dir")).expect("symlink dir");
        symlink(real_dir.join("opencode.db"), scan_root.join("opencode.db")).expect("symlink file");

        let outcome = scan_roots(&[scan_root], &options());
        assert_eq!(outcome.paths, Vec::<PathBuf>::new());
    }

    #[test]
    fn respects_max_results_cap() {
        let fixture = FixtureDir::new("cap");
        for dir in ["a", "b", "c"] {
            create_db(&fixture.path.join(dir).join("opencode.db"));
        }
        let mut opts = options();
        opts.max_results = 2;
        let outcome = scan_roots(std::slice::from_ref(&fixture.path), &opts);
        assert_eq!(outcome.paths.len(), 2);
        assert!(outcome.capped);
    }
}
