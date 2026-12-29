use std::path::{Path, PathBuf};

use crate::model::{Settings, TargetPaths, Theme, SETTINGS_FILE};

const APP_DIR: &str = "omo-config-switcher";
const DEFAULT_OPENCODE_TARGET: &str = "~/.config/opencode/opencode.json";
const DEFAULT_OMO_TARGET: &str = "~/.omo/omo.jsonc";

fn usable_xdg_dir(value: Option<&Path>) -> Option<&Path> {
    value.filter(|path| !path.as_os_str().is_empty() && path.is_absolute())
}

fn usable_home(home: Option<&Path>) -> Option<&Path> {
    home.filter(|path| !path.as_os_str().is_empty())
}

/// Computes the XDG data root from injected `XDG_DATA_HOME` and home values.
///
/// Empty or relative `XDG_DATA_HOME` values are ignored per the XDG specification. Returns `None`
/// when neither a usable XDG directory nor a home directory is available.
#[must_use]
pub fn data_root_in(xdg_data_home: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    usable_xdg_dir(xdg_data_home)
        .map(|dir| dir.join(APP_DIR))
        .or_else(|| usable_home(home).map(|home| home.join(".local/share").join(APP_DIR)))
}

/// Computes the XDG config settings file from injected `XDG_CONFIG_HOME` and home values.
///
/// Empty or relative `XDG_CONFIG_HOME` values are ignored per the XDG specification. Returns
/// `None` when neither a usable XDG directory nor a home directory is available.
#[must_use]
pub fn xdg_settings_file_in(
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    usable_xdg_dir(xdg_config_home)
        .map(|dir| dir.join(APP_DIR).join(SETTINGS_FILE))
        .or_else(|| {
            usable_home(home).map(|home| home.join(".config").join(APP_DIR).join(SETTINGS_FILE))
        })
}

/// Resolves the settings file for `root`, preferring an existing legacy root file.
///
/// This pure helper lets tests inject XDG and home values without reading process environment.
#[must_use]
pub fn settings_file_in(
    root: &Path,
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> PathBuf {
    let legacy = root.join(SETTINGS_FILE);
    if legacy.is_file() {
        return legacy;
    }
    xdg_settings_file_in(xdg_config_home, home).unwrap_or(legacy)
}

/// Returns the settings file for `root` for the current platform.
///
/// Windows keeps the portable `<root>/switcher.settings.json`. Linux uses the legacy root file
/// when created by tests or an existing portable install, otherwise the XDG config path.
#[must_use]
pub fn settings_file(root: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        root.join(SETTINGS_FILE)
    }
    #[cfg(not(windows))]
    {
        let xdg = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        let home = super::home_dir();
        settings_file_in(root, xdg.as_deref(), home.as_deref())
    }
}

/// Builds the first-start settings for the current platform.
#[must_use]
pub fn default_settings() -> Settings {
    #[cfg(windows)]
    {
        default_settings_in(None)
    }
    #[cfg(not(windows))]
    {
        let xdg = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        default_settings_in(xdg.as_deref())
    }
}

/// Builds the first-start settings from an injected `XDG_CONFIG_HOME`.
///
/// The `OpenCode` target honors a non-empty absolute `XDG_CONFIG_HOME`; the OMO default is always
/// the home-relative `~/.omo/omo.jsonc`.
#[must_use]
pub fn default_settings_in(xdg_config_home: Option<&Path>) -> Settings {
    let opencode = usable_xdg_dir(xdg_config_home).map_or_else(
        || DEFAULT_OPENCODE_TARGET.to_string(),
        |dir| {
            dir.join("opencode/opencode.json")
                .to_string_lossy()
                .into_owned()
        },
    );
    Settings {
        targets: TargetPaths {
            opencode,
            omo: DEFAULT_OMO_TARGET.to_string(),
        },
        theme: Theme::System,
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{data_root_in, default_settings_in, settings_file_in, xdg_settings_file_in};
    use crate::model::{Theme, SETTINGS_FILE};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(name: &str) -> Self {
            let base = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("unit-work");
            fs::create_dir_all(&base).expect("create unit work dir");
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after epoch")
                .as_nanos();
            let path = base.join(format!("{name}-{}-{stamp}", std::process::id()));
            fs::create_dir_all(&path).expect("create temp dir");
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
    fn xdg_helpers_ignore_empty_or_relative_xdg_vars() {
        let dir = TempDir::new("xdg-pure");
        let xdg = dir.path().join("xdg");
        let home = dir.path().join("home");
        let data_fallback = home.join(".local/share/omo-config-switcher");
        let config_fallback = home.join(".config/omo-config-switcher/switcher.settings.json");

        assert_eq!(
            data_root_in(Some(&xdg), Some(&home)),
            Some(xdg.join("omo-config-switcher"))
        );
        assert_eq!(data_root_in(None, Some(&home)), Some(data_fallback.clone()));
        for bad in [Some(Path::new("")), Some(Path::new("rel/data")), None] {
            assert_eq!(data_root_in(bad, Some(&home)), Some(data_fallback.clone()));
        }
        assert_eq!(data_root_in(Some(Path::new("rel")), None), None);
        assert_eq!(data_root_in(None, None), None);

        assert_eq!(
            xdg_settings_file_in(Some(&xdg), Some(&home)),
            Some(xdg.join("omo-config-switcher/switcher.settings.json"))
        );
        for bad in [Some(Path::new("")), Some(Path::new("rel/config")), None] {
            assert_eq!(
                xdg_settings_file_in(bad, Some(&home)),
                Some(config_fallback.clone())
            );
        }
        assert_eq!(xdg_settings_file_in(Some(Path::new("rel")), None), None);
        assert_eq!(xdg_settings_file_in(None, None), None);
    }

    #[test]
    fn settings_file_in_prefers_local_then_xdg_then_root_fallback() {
        let dir = TempDir::new("settings-file-in");
        let root = dir.path().join("root");
        fs::create_dir_all(&root).expect("create root");
        let xdg = dir.path().join("xdg");
        let home = dir.path().join("home");
        let local = root.join(SETTINGS_FILE);

        assert_eq!(
            settings_file_in(&root, Some(&xdg), Some(&home)),
            xdg.join("omo-config-switcher").join(SETTINGS_FILE)
        );
        assert_eq!(
            settings_file_in(&root, Some(Path::new("relative")), Some(&home)),
            home.join(".config/omo-config-switcher").join(SETTINGS_FILE)
        );
        assert_eq!(settings_file_in(&root, None, None), local);

        fs::write(&local, "{}").expect("write local settings");
        assert_eq!(settings_file_in(&root, Some(&xdg), Some(&home)), local);
    }

    #[test]
    fn default_settings_in_uses_absolute_xdg_or_tilde_fallback() {
        let dir = TempDir::new("default-settings-in");
        let xdg = dir.path().join("xdg-config");
        let settings = default_settings_in(Some(&xdg));
        assert_eq!(
            settings.targets.opencode,
            xdg.join("opencode/opencode.json")
                .to_string_lossy()
                .into_owned()
        );
        assert_eq!(settings.targets.omo, "~/.omo/omo.jsonc");
        assert_eq!(settings.theme, Theme::System);

        for fallback in [
            default_settings_in(None),
            default_settings_in(Some(Path::new(""))),
            default_settings_in(Some(Path::new("relative/xdg"))),
        ] {
            assert_eq!(
                fallback.targets.opencode,
                "~/.config/opencode/opencode.json"
            );
            assert_eq!(fallback.targets.omo, "~/.omo/omo.jsonc");
            assert_eq!(fallback.theme, Theme::System);
        }

        assert_eq!(
            crate::paths::expand_home("plain/config.json"),
            PathBuf::from("plain/config.json")
        );
    }
}
