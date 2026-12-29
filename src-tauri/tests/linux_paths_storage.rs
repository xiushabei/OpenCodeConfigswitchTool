#![cfg(target_os = "linux")]

mod support;

use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;

use support::TestRoot;
use switcher_core::{paths, storage, AppError};

#[test]
fn direct_atomic_write_preserves_symlink_mode_and_leaves_no_temp_files() {
    let root = TestRoot::new("atomic-symlink");
    let dir = root.path().join("files");
    fs::create_dir_all(&dir).expect("create files dir");
    let referent = dir.join("referent.json");
    fs::write(&referent, b"{\"old\":true}").expect("write referent");
    fs::set_permissions(&referent, fs::Permissions::from_mode(0o640)).expect("set 0640");

    let link = dir.join("link.json");
    symlink("referent.json", &link).expect("create relative symlink");

    storage::atomic_write(&link, b"{\"new\":true}\n").expect("atomic write through link");

    assert!(fs::symlink_metadata(&link)
        .expect("link metadata")
        .file_type()
        .is_symlink());
    assert_eq!(
        fs::read_link(&link).expect("read link"),
        Path::new("referent.json")
    );
    assert_eq!(
        fs::read(&referent).expect("read referent"),
        b"{\"new\":true}\n"
    );
    assert_eq!(
        fs::metadata(&referent)
            .expect("referent metadata")
            .permissions()
            .mode()
            & 0o777,
        0o640
    );
    for entry in fs::read_dir(&dir).expect("read files dir") {
        let name = entry
            .expect("dir entry")
            .file_name()
            .to_string_lossy()
            .into_owned();
        assert!(
            !name.contains(".omo-switcher-tmp"),
            "leftover temp file {name}"
        );
    }
}

#[test]
fn dangling_symlink_write_target_is_rejected_without_replacing_link() {
    let root = TestRoot::new("dangling-symlink");
    let link = root.path().join("dangling.json");
    symlink("missing-referent.json", &link).expect("create dangling symlink");

    assert!(matches!(
        paths::resolve_write_target(&link),
        Err(AppError::Io { .. })
    ));
    assert!(matches!(
        storage::atomic_write(&link, b"data"),
        Err(AppError::Io { .. })
    ));
    assert!(fs::symlink_metadata(&link)
        .expect("link metadata")
        .file_type()
        .is_symlink());
}

#[test]
fn settings_and_ensure_settings_use_seeded_local_root() {
    let root = TestRoot::new("local-settings");
    root.seed_settings("targets/opencode.json", "targets/omo.json", "system");
    let local = root.path().join("switcher.settings.json");

    assert_eq!(paths::settings_file(root.path()), local);
    assert_eq!(
        storage::ensure_settings(root.path()).expect("ensure settings"),
        local
    );

    let mut settings = storage::read_settings(root.path()).expect("read settings");
    settings.theme = switcher_core::Theme::Dark;
    storage::write_settings(root.path(), &settings).expect("write settings");

    assert_eq!(
        storage::read_settings(root.path())
            .expect("re-read settings")
            .theme,
        switcher_core::Theme::Dark
    );
}
