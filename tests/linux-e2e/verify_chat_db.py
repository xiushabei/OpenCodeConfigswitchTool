#!/usr/bin/env python3
"""Host-side SQLite verification after S3 chat session deletion (stdlib only).

Usage:
  python3 verify_chat_db.py <db_path> <deleted_id> <survivor_id> <chat_backup_dir> <survivor_text>
"""

import json
import os
import sqlite3
import sys


def scalar(conn, sql, params=()):
    return conn.execute(sql, params).fetchone()[0]


def main():
    if len(sys.argv) != 6:
        sys.stderr.write(
            "Usage: verify_chat_db.py <db> <deleted_id> <survivor_id> <backup_dir> <survivor_text>\n"
        )
        return 2

    db_path, deleted_id, survivor_id, backup_dir, survivor_text = sys.argv[1:6]
    if not os.path.isfile(db_path):
        sys.stderr.write("Database missing: %s\n" % db_path)
        return 1

    conn = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    try:
        deleted_sessions = scalar(conn, "SELECT COUNT(*) FROM session WHERE id = ?", (deleted_id,))
        survivor_sessions = scalar(conn, "SELECT COUNT(*) FROM session WHERE id = ?", (survivor_id,))
        deleted_messages = scalar(conn, "SELECT COUNT(*) FROM message WHERE session_id = ?", (deleted_id,))
        deleted_parts = scalar(conn, "SELECT COUNT(*) FROM part WHERE session_id = ?", (deleted_id,))
        survivor_messages = scalar(conn, "SELECT COUNT(*) FROM message WHERE session_id = ?", (survivor_id,))
        survivor_text_rows = scalar(
            conn,
            "SELECT COUNT(*) FROM part WHERE session_id = ? AND instr(data, ?) > 0",
            (survivor_id, survivor_text),
        )
        fk_violations = conn.execute("PRAGMA foreign_key_check").fetchall()
        total_sessions = scalar(conn, "SELECT COUNT(*) FROM session")
    finally:
        conn.close()

    if deleted_sessions != 0:
        sys.stderr.write("Deleted session row still present (%s)\n" % deleted_sessions)
        return 1
    if survivor_sessions != 1:
        sys.stderr.write("Survivor session count wrong: %s\n" % survivor_sessions)
        return 1
    if deleted_messages != 0 or deleted_parts != 0:
        sys.stderr.write(
            "Child rows not cleaned: messages=%s parts=%s\n" % (deleted_messages, deleted_parts)
        )
        return 1
    if survivor_messages == 0 or survivor_text_rows == 0:
        sys.stderr.write("Survivor content missing: messages=%s text=%s\n" % (survivor_messages, survivor_text_rows))
        return 1
    if fk_violations:
        sys.stderr.write("Foreign key violations: %r\n" % (fk_violations,))
        return 1

    if not os.path.isdir(backup_dir):
        sys.stderr.write("Chat backup directory missing: %s\n" % backup_dir)
        return 1
    db_backups = []
    for name in sorted(os.listdir(backup_dir)):
        full = os.path.join(backup_dir, name)
        if name.endswith(".db") and os.path.isfile(full) and os.path.getsize(full) > 0:
            db_backups.append((full, os.path.getsize(full)))

    if not db_backups:
        sys.stderr.write("No non-empty .db backup found in %s\n" % backup_dir)
        return 1

    newest_backup, newest_size = max(db_backups, key=lambda item: os.path.getmtime(item[0]))
    bconn = sqlite3.connect("file:%s?mode=ro" % newest_backup, uri=True)
    try:
        backup_has_deleted = scalar(bconn, "SELECT COUNT(*) FROM session WHERE id = ?", (deleted_id,))
        backup_has_survivor = scalar(bconn, "SELECT COUNT(*) FROM session WHERE id = ?", (survivor_id,))
    finally:
        bconn.close()
    if backup_has_deleted != 1 or backup_has_survivor != 1:
        sys.stderr.write(
            "Backup snapshot does not contain pre-delete state (deleted=%s survivor=%s)\n"
            % (backup_has_deleted, backup_has_survivor)
        )
        return 1

    summary = {
        "deletedSessionRows": deleted_sessions,
        "survivorSessionRows": survivor_sessions,
        "deletedMessageRows": deleted_messages,
        "deletedPartRows": deleted_parts,
        "survivorMessageRows": survivor_messages,
        "survivorPartRowsWithSnippet": survivor_text_rows,
        "totalSessionRowsAfterDelete": total_sessions,
        "foreignKeyViolations": len(fk_violations),
        "backupDbCount": len(db_backups),
        "newestBackup": os.path.basename(newest_backup),
        "newestBackupBytes": newest_size,
        "backupContainsDeletedSession": True,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
