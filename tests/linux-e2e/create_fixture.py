#!/usr/bin/env python3
"""Create isolated Linux E2E fixtures under <repo>/.qa-linux (stdlib only).

Usage: python3 tests/linux-e2e/create_fixture.py <QA_DIR>
Never touches .qa-linux/evidence. Cleans only fixed fixture subdirectories.
"""

import json
import os
import shlex
import shutil
import sqlite3
import sys

V1_DDL = """
PRAGMA foreign_keys = ON;
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  directory TEXT NOT NULL,
  parent_id TEXT,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL
);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL,
  FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE
);
CREATE INDEX session_parent_idx ON session(parent_id);
CREATE INDEX message_session_time_idx ON message(session_id, time_created, id);
CREATE INDEX part_message_time_idx ON part(message_id, time_created, id);
CREATE INDEX part_session_idx ON part(session_id);
"""

FIXTURE_SUBDIRS = (
    "home",
    "xdg-config",
    "xdg-data",
    "xdg-cache",
    "custom-db",
    "targets",
    "fake-proc",
)

MODEL_IDS = ["openai/gpt-4.1", "anthropic/claude-sonnet-4", "colorgarden/kimi-k3"]

OPENCODE_BASELINE = '// launch baseline\n{"model":"openai/original","kept":true}\n'
OMO_BASELINE = '{"opencode":{"agents":{"build":{"model":"openai/original"}}}}\n'

DELETE_SESSION_ID = "s1-delete-me"
DELETE_SESSION_TITLE = "Linux QA 待删除会话"
SURVIVOR_SESSION_ID = "s2-survivor"
SURVIVOR_SESSION_TITLE = "Linux QA 幸存会话"
SURVIVOR_PART_TEXT = "Linux QA survivor keep snippet 9c7e"
DELETE_PART_TEXT = "Linux QA delete-me unique snippet 0f3a"


def write_text(path, content, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(content)
    if mode is not None:
        os.chmod(path, mode)


def insert_v1_session(conn, session_id, title, msg_base_id, text_snippet, base_time):
    conn.execute(
        "INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) "
        "VALUES (?, ?, '/work', NULL, ?, ?)",
        (session_id, title, base_time, base_time + 500),
    )
    conn.execute(
        "INSERT INTO message (id, session_id, time_created, time_updated, data) "
        "VALUES (?, ?, ?, ?, ?)",
        (msg_base_id + "-u", session_id, base_time, base_time, json.dumps({"role": "user"})),
    )
    conn.execute(
        "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            msg_base_id + "-p1",
            msg_base_id + "-u",
            session_id,
            base_time,
            base_time,
            json.dumps({"type": "text", "text": text_snippet}),
        ),
    )
    conn.execute(
        "INSERT INTO message (id, session_id, time_created, time_updated, data) "
        "VALUES (?, ?, ?, ?, ?)",
        (
            msg_base_id + "-a",
            session_id,
            base_time + 100,
            base_time + 100,
            json.dumps({"role": "assistant"}),
        ),
    )
    conn.execute(
        "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            msg_base_id + "-p2",
            msg_base_id + "-a",
            session_id,
            base_time + 100,
            base_time + 100,
            json.dumps({"type": "text", "text": "reply: " + text_snippet}),
        ),
    )


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("Usage: create_fixture.py <QA_DIR>\n")
        return 2
    qa_dir = os.path.realpath(os.path.abspath(sys.argv[1]))
    if not qa_dir or qa_dir in ("/", os.path.expanduser("~")):
        sys.stderr.write("Refusing unsafe QA_DIR: %r\n" % qa_dir)
        return 2

    os.makedirs(qa_dir, exist_ok=True)
    for name in FIXTURE_SUBDIRS:
        target = os.path.join(qa_dir, name)
        if os.path.commonpath([qa_dir, target]) != qa_dir:
            raise RuntimeError("Refusing to clean outside QA_DIR: %s" % target)
        shutil.rmtree(target, ignore_errors=True)
        os.makedirs(target, exist_ok=True)

    home = os.path.join(qa_dir, "home")
    xdg_config = os.path.join(qa_dir, "xdg-config")
    xdg_data = os.path.join(qa_dir, "xdg-data")
    xdg_cache = os.path.join(qa_dir, "xdg-cache")
    data_root = os.path.join(xdg_data, "omo-config-switcher")
    settings_file = os.path.join(xdg_config, "omo-config-switcher", "switcher.settings.json")

    opencode_target = os.path.join(xdg_config, "opencode", "opencode.json")
    omo_target_setting = "~/.omo/omo.jsonc"
    omo_resolved = os.path.join(home, ".omo", "omo.jsonc")
    write_text(opencode_target, OPENCODE_BASELINE)
    write_text(omo_resolved, OMO_BASELINE)

    synthetic_db = os.path.join(qa_dir, "custom-db", "opencode.db")
    default_db_path = os.path.join(xdg_data, "opencode", "opencode.db")
    if os.path.exists(default_db_path):
        raise RuntimeError("Synthetic DB must not live at default DB path")

    fake_log = os.path.join(home, "fake-opencode.log")
    fake_bin_dir = os.path.join(home, ".opencode", "bin")
    fake_cli = os.path.join(fake_bin_dir, "opencode")
    os.makedirs(fake_bin_dir, exist_ok=True)

    model_lines = " ".join(shlex.quote(model_id) for model_id in MODEL_IDS)
    fake_script = (
        "#!/usr/bin/env bash\n"
        "set -u\n"
        "LOG_FILE=%s\n"
        "DB_PATH=%s\n"
        "printf '%%s\\t%%s\\t%%s\\n' \"$*\" \"${OPENCODE_CONFIG:-}\" \"$PWD\" >> \"$LOG_FILE\"\n"
        "if [ \"${1:-}\" = \"db\" ] && [ \"${2:-}\" = \"path\" ]; then\n"
        "  printf '%%s\\n' \"$DB_PATH\"\n"
        "  exit 0\n"
        "fi\n"
        "if [ \"${1:-}\" = \"models\" ]; then\n"
        "  printf '%%s\\n' %s\n"
        "  exit 0\n"
        "fi\n"
        "exit 0\n"
        % (shlex.quote(fake_log), shlex.quote(synthetic_db), model_lines)
    )
    write_text(fake_cli, fake_script, mode=0o755)

    conn = sqlite3.connect(synthetic_db)
    try:
        conn.executescript(V1_DDL)
        insert_v1_session(
            conn,
            DELETE_SESSION_ID,
            DELETE_SESSION_TITLE,
            "m-delete",
            DELETE_PART_TEXT,
            1700000001000,
        )
        insert_v1_session(
            conn,
            SURVIVOR_SESSION_ID,
            SURVIVOR_SESSION_TITLE,
            "m-survivor",
            SURVIVOR_PART_TEXT,
            1700000100000,
        )
        conn.commit()
        session_count = conn.execute("SELECT COUNT(*) FROM session").fetchone()[0]
        if session_count != 2:
            raise RuntimeError("Expected 2 fixture sessions, got %s" % session_count)
    finally:
        conn.close()

    manifest = {
        "qaDir": qa_dir,
        "home": home,
        "xdgConfigHome": xdg_config,
        "xdgDataHome": xdg_data,
        "xdgCacheHome": xdg_cache,
        "dataRoot": data_root,
        "settingsFile": settings_file,
        "opencodeTarget": opencode_target,
        "omoTargetSetting": omo_target_setting,
        "omoResolvedPath": omo_resolved,
        "opencodeBaseline": OPENCODE_BASELINE,
        "omoBaseline": OMO_BASELINE,
        "syntheticDbPath": synthetic_db,
        "syntheticDbCanonical": os.path.realpath(synthetic_db),
        "defaultDbPath": default_db_path,
        "fakeCliPath": fake_cli,
        "fakeLogPath": fake_log,
        "fakeProcDir": os.path.join(qa_dir, "fake-proc"),
        "fakePidFile": os.path.join(qa_dir, "fake-proc", "opencode.pid"),
        "deleteSessionId": DELETE_SESSION_ID,
        "deleteSessionTitle": DELETE_SESSION_TITLE,
        "survivorSessionId": SURVIVOR_SESSION_ID,
        "survivorSessionTitle": SURVIVOR_SESSION_TITLE,
        "survivorPartText": SURVIVOR_PART_TEXT,
        "deletePartText": DELETE_PART_TEXT,
        "modelIds": MODEL_IDS,
        "posixAtomicTest": "src-tauri/tests/linux_atomic_write.rs::apply_to_symlink_keeps_link_updates_referent_backs_up_and_preserves_mode",
    }
    manifest_path = os.path.join(qa_dir, "fixture-manifest.json")
    tmp_path = manifest_path + ".tmp"
    write_text(tmp_path, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    os.replace(tmp_path, manifest_path)
    print("Fixture created at %s (db=%s)" % (qa_dir, synthetic_db))
    return 0


if __name__ == "__main__":
    sys.exit(main())
