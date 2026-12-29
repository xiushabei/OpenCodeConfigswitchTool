use switcher_core::chat::DiscoveryResult;

#[test]
fn discovery_result_serializes_camel_case_fields() {
    let result = DiscoveryResult {
        paths: vec!["/tmp/opencode.db".to_string()],
        searched_all_drives: true,
        warnings: Vec::new(),
    };
    let json = serde_json::to_value(&result).expect("serialize DiscoveryResult");
    assert_eq!(
        json.get("searchedAllDrives"),
        Some(&serde_json::json!(true))
    );
    assert!(json.get("searched_all_drives").is_none());
}

#[cfg(target_os = "linux")]
#[test]
fn linux_process_guard_uses_proc_scan_not_platform_stub() {
    use switcher_core::chat::{self, ChatError};

    match chat::opencode_running() {
        Ok(_) => {}
        Err(ChatError::Blocked { reason }) => {
            assert_ne!(reason, "", "expected non-empty blocked reason");
            assert!(!reason.contains("当前平台无法可靠检查 OpenCode 进程"));
        }
        Err(other) => panic!("unexpected error from opencode_running: {other}"),
    }
}
