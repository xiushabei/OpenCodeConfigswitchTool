#![cfg(target_os = "linux")]

mod support;

use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

use support::{preset, TestRoot};
use switcher_core::{Settings, Target, TargetPaths, Theme};

#[test]
fn apply_to_symlink_keeps_link_updates_referent_backs_up_and_preserves_mode() {
    let root = TestRoot::new("apply-symlink");
    root.seed_settings("targets/opencode-link.json", "targets/omo.json", "system");

    let targets_dir = root.path().join("targets");
    fs::create_dir_all(&targets_dir).expect("create targets dir");
    let referent = targets_dir.join("real-opencode.json");
    let original = b"{\n  // exact original bytes\n  \"model\": \"old\"\n}\n";
    fs::write(&referent, original).expect("write referent");
    fs::set_permissions(&referent, fs::Permissions::from_mode(0o600)).expect("set 0600");

    let link = targets_dir.join("opencode-link.json");
    symlink(&referent, &link).expect("create symlink");

    let engine = root.engine();
    let content = "{\"model\":\"new\"}\n";
    let id = engine
        .save_preset(preset(Target::Opencode, "Symlink preset", content))
        .expect("save preset")
        .presets
        .into_iter()
        .find(|preset| preset.name == "Symlink preset")
        .expect("saved preset present")
        .id;

    let result = engine.apply_preset(&id).expect("apply through symlink");

    assert!(fs::symlink_metadata(&link)
        .expect("link metadata")
        .file_type()
        .is_symlink());
    assert_eq!(fs::read_link(&link).expect("read link"), referent);
    assert_eq!(
        fs::read(&referent).expect("read referent"),
        content.as_bytes()
    );
    assert_eq!(
        fs::metadata(&referent)
            .expect("referent metadata")
            .permissions()
            .mode()
            & 0o777,
        0o600
    );

    let backup = result.backup.expect("backup created");
    assert!(backup.starts_with("backups/"));
    assert_eq!(
        fs::read(root.path().join(backup)).expect("read backup"),
        original
    );

    let opencode = result
        .snapshot
        .targets
        .iter()
        .find(|state| state.target == Target::Opencode)
        .expect("opencode state");
    assert_eq!(opencode.content.as_deref(), Some(content));
}

#[test]
fn case_differing_targets_save_via_engine() {
    let root = TestRoot::new("case-settings");
    root.seed_settings("targets/initial.json", "targets/other.json", "system");

    let saved = root
        .engine()
        .save_settings(Settings {
            targets: TargetPaths {
                opencode: "targets/Config.json".to_string(),
                omo: "targets/config.json".to_string(),
            },
            theme: Theme::Dark,
        })
        .expect("case-differing settings save");

    assert_eq!(saved.settings.targets.opencode, "targets/Config.json");
    assert_eq!(saved.settings.targets.omo, "targets/config.json");
    assert_eq!(saved.settings.theme, Theme::Dark);

    let stored = root.read("switcher.settings.json");
    assert!(stored.contains("targets/Config.json"), "{stored}");
    assert!(stored.contains("targets/config.json"), "{stored}");
}
