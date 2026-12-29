use std::path::PathBuf;

use tauri::State;

use crate::chat::{
    self, ChatError, DeleteOptions, DeletePreview, DeleteReport, DiscoveryResult, SessionList,
    SessionRead, Sort,
};
use crate::engine::Engine;

/// Locates candidate chat databases. A filesystem search is cached per process and only runs when
/// the environment, CLI, and default paths all miss.
///
/// # Errors
///
/// Returns a user-facing message when the blocking task cannot be joined.
#[tauri::command]
pub async fn discover_chat_databases() -> Result<DiscoveryResult, String> {
    tauri::async_runtime::spawn_blocking(chat::discover)
        .await
        .map_err(|err| format!("聊天数据库发现任务异常结束：{err}"))
}

/// Lists sessions with logical JSON sizes and message counts.
///
/// # Errors
///
/// Returns a user-facing message for an invalid sort key, an unreadable or unrecognised database,
/// or a failed blocking task.
#[tauri::command]
pub async fn list_chat_sessions(
    path: String,
    sort: String,
    descending: bool,
) -> Result<SessionList, String> {
    let path = db_path(&path);
    let sort = Sort::parse(&sort).ok_or_else(|| format!("排序方式无效：{sort}"))?;
    tauri::async_runtime::spawn_blocking(move || chat::list_sessions(&path, sort, descending))
        .await
        .map_err(|err| format!("会话列表任务异常结束：{err}"))?
        .map_err(|err| err.to_string())
}

/// Reads one session with bounded text, tool summaries, and no raw base64 payloads.
///
/// # Errors
///
/// Returns a user-facing message when the session or database cannot be read, or the blocking task
/// fails.
#[tauri::command]
pub async fn read_chat_session(path: String, session_id: String) -> Result<SessionRead, String> {
    let path = db_path(&path);
    tauri::async_runtime::spawn_blocking(move || chat::read_session(&path, &session_id))
        .await
        .map_err(|err| format!("会话内容任务异常结束：{err}"))?
        .map_err(|err| err.to_string())
}

/// Recomputes the descendant set, its size, and the live process block state.
///
/// # Errors
///
/// Returns a user-facing message when the database cannot be read or the blocking task fails.
#[tauri::command]
pub async fn preview_chat_delete(
    path: String,
    session_id: String,
) -> Result<DeletePreview, String> {
    let path = db_path(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let mut preview = chat::preview_delete(&path, &session_id)?;
        preview.blocked_reason = match chat::opencode_running() {
            Ok(true) => Some("检测到 OpenCode 正在运行，请完全退出后再删除。".to_string()),
            Ok(false) => None,
            Err(err) => Some(format!("无法确认 OpenCode 是否正在运行，已阻止删除：{err}")),
        };
        Ok::<_, ChatError>(preview)
    })
    .await
    .map_err(|err| format!("删除预览任务异常结束：{err}"))?
    .map_err(|err| err.to_string())
}

/// Deletes a confirmed session subtree after a second process check and an optional backup.
///
/// `backup_before_delete` is the IPC key `backupBeforeDelete`. Omitting it keeps the previous
/// behaviour and creates a compact SQLite snapshot before the transaction. Passing `false` skips
/// the backup entirely: no `backups/` directory is created, the report's `backup` field is empty,
/// and the message states that no backup was created.
///
/// # Errors
///
/// Returns a user-facing message when `OpenCode` is running or the check fails, when the confirmed
/// set no longer matches the recomputed descendants, or when the required backup or transaction
/// fails.
#[tauri::command]
pub async fn delete_chat_session(
    path: String,
    session_id: String,
    confirmed_session_ids: Vec<String>,
    backup_before_delete: Option<bool>,
    engine: State<'_, Engine>,
) -> Result<DeleteReport, String> {
    let options = DeleteOptions {
        backup_before_delete: backup_before_delete.unwrap_or(true),
    };
    let root = engine.root().to_path_buf();
    let path = db_path(&path);
    tauri::async_runtime::spawn_blocking(move || {
        if chat::opencode_running()? {
            return Err(ChatError::Blocked {
                reason: "检测到 OpenCode 进程，删除已取消。".to_string(),
            });
        }
        chat::execute_delete_with_options(
            &path,
            &root,
            &session_id,
            &confirmed_session_ids,
            options,
        )
    })
    .await
    .map_err(|err| format!("删除任务异常结束：{err}"))?
    .map_err(|err| err.to_string())
}

#[cfg(target_os = "linux")]
fn db_path(raw: &str) -> PathBuf {
    crate::paths::expand_home(raw.trim())
}

#[cfg(not(target_os = "linux"))]
fn db_path(raw: &str) -> PathBuf {
    PathBuf::from(raw)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::db_path;

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_db_path_trims_outer_whitespace() {
        assert_eq!(
            db_path("  /tmp/opencode.db  "),
            PathBuf::from("/tmp/opencode.db")
        );
    }

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn non_linux_db_path_keeps_raw_input() {
        assert_eq!(
            db_path("  /tmp/opencode.db  "),
            PathBuf::from("  /tmp/opencode.db  ")
        );
    }
}
