import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { WD_BASE, WDSession, waitFor } from './wd-client.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..', '..');
const QA_DIR = path.resolve(process.env.QA_DIR || path.join(ROOT_DIR, '.qa-linux'));
const EVIDENCE_DIR = path.join(QA_DIR, 'evidence');
const MANIFEST_PATH = path.join(QA_DIR, 'fixture-manifest.json');
const CREATE_FIXTURE_PY = path.join(SCRIPT_DIR, 'create_fixture.py');
const VERIFY_CHAT_DB_PY = path.join(SCRIPT_DIR, 'verify_chat_db.py');
const APP_BIN = '/usr/bin/omo-config-switcher';
const TAURI_DRIVER_BIN = process.env.TAURI_DRIVER_BIN || '';
const WEBKIT_WEBDRIVER_BIN = process.env.WEBKIT_WEBDRIVER_BIN || '/usr/bin/WebKitWebDriver';
const DRIVER_PORT = 4444;
const DRIVER_NATIVE_PORT = 4445;
const DRIVER_LOG_PATH = path.join(EVIDENCE_DIR, 'tauri-driver.log');
const REPORT_PATH = process.env.E2E_REPORT_PATH || path.join(EVIDENCE_DIR, 'e2e-report.json');
const DRIVER_LABEL_PREFIX = process.env.E2E_DRIVER_LABEL_PREFIX || '';

fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

const report = {
  commitSha: process.env.GITHUB_SHA || process.env.COMMIT_SHA || 'local',
  mode: process.env.E2E_MODE || 'x11',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  error: null,
  scenarios: {},
};

function saveReport() {
  const tmp = `${REPORT_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, REPORT_PATH);
}
saveReport();

function assertStep(assertions, condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
  assertions.push(message);
  console.log(`  [PASS] ${message}`);
}

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function runPython(args, timeoutMs = 30000) {
  return execFileSync('python3', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: process.env,
  }).trim();
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function switcherAppPids() {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
      const first = cmdline.split('\0')[0];
      if (first === APP_BIN) pids.push(Number(entry));
    } catch {
      // Process exited between readdir and read.
    }
  }
  return pids;
}

function killSwitcherProcesses() {
  try {
    execSync("pkill -9 -f '^/usr/bin/omo-config-switcher( |$)' || true", {
      shell: '/bin/sh',
      stdio: 'ignore',
      timeout: 10000,
    });
  } catch {
    // Ephemeral CI cleanup best effort.
  }
}

let driverChild = null;
let driverLogFd = null;
let currentDriverLogPath = DRIVER_LOG_PATH;
let driverSpawnError = null;
let fakeChild = null;
let activeSession = null;
let cleanupPromise = null;

function killFakeChildSync() {
  if (fakeChild) {
    try {
      fakeChild.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    fakeChild = null;
  }
}

function driverLogTail(maxChars = 6000) {
  try {
    const text = fs.readFileSync(currentDriverLogPath, 'utf8');
    return text.slice(-maxChars);
  } catch (error) {
    return `<unreadable driver log: ${error.message}>`;
  }
}

async function startDriver(label = 'run') {
  await stopDriver();
  currentDriverLogPath = path.join(EVIDENCE_DIR, `tauri-driver-${DRIVER_LABEL_PREFIX}${label}.log`);
  driverSpawnError = null;
  for (const [labelName, bin] of [
    ['TAURI_DRIVER_BIN', TAURI_DRIVER_BIN],
    ['WEBKIT_WEBDRIVER_BIN', WEBKIT_WEBDRIVER_BIN],
    ['APP_BIN', APP_BIN],
  ]) {
    if (!bin || !fs.existsSync(bin)) {
      throw new Error(`${labelName} binary not found: ${bin}`);
    }
  }
  driverLogFd = fs.openSync(currentDriverLogPath, 'w');
  driverChild = spawn(
    TAURI_DRIVER_BIN,
    [
      '--port',
      String(DRIVER_PORT),
      '--native-port',
      String(DRIVER_NATIVE_PORT),
      '--native-driver',
      WEBKIT_WEBDRIVER_BIN,
    ],
    {
      env: process.env,
      stdio: ['ignore', driverLogFd, driverLogFd],
    },
  );
  driverChild.on('error', (error) => {
    driverSpawnError = error;
  });
  await waitFor(
    'tauri-driver WebDriver /status ready',
    async () => {
      if (driverSpawnError) {
        throw new Error(`tauri-driver spawn error: ${driverSpawnError.message}`);
      }
      if (driverChild.exitCode !== null) {
        throw new Error(`tauri-driver exited early (code=${driverChild.exitCode}): ${driverLogTail()}`);
      }
      try {
        const response = await fetch(`${WD_BASE}/status`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) return false;
        const body = await response.json();
        return body?.value?.ready !== false;
      } catch {
        return false;
      }
    },
    30000,
    250,
  );
  console.log('tauri-driver is ready on', WD_BASE);
}

async function stopDriver() {
  const child = driverChild;
  driverChild = null;
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => {
      const timer = setTimeout(() => {
        clearTimeout(timer);
        resolve(false);
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore signal errors.
    }
    const cleanExit = await exited;
    if (!cleanExit && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    }
  }
  if (driverLogFd !== null) {
    try {
      fs.closeSync(driverLogFd);
    } catch {
      // Already closed.
    }
    driverLogFd = null;
  }
  try {
    execSync('pkill -9 -x WebKitWebDriver || true', {
      shell: '/bin/sh',
      stdio: 'ignore',
      timeout: 10000,
    });
  } catch {
    // Best effort final cleanup.
  }
}

async function resetFixtures() {
  killFakeChildSync();
  killSwitcherProcesses();
  await waitFor('previous switcher app processes exited', () => switcherAppPids().length === 0, 10000);
  runPython([CREATE_FIXTURE_PY, QA_DIR]);
}

async function startFakeOpenCode(manifest) {
  fs.mkdirSync(manifest.fakeProcDir, { recursive: true });
  const linkPath = path.join(manifest.fakeProcDir, 'opencode');
  fs.rmSync(linkPath, { force: true });
  fs.symlinkSync('/bin/sleep', linkPath);
  const child = spawn(linkPath, ['60'], { stdio: 'ignore' });
  let spawnError = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  fakeChild = child;
  if (!child.pid) {
    throw new Error('Failed to spawn fake opencode sleep process');
  }
  const pid = child.pid;
  await waitFor(
    `/proc/${pid}/comm equals "opencode"`,
    () => {
      if (spawnError) throw new Error(`fake opencode spawn error: ${spawnError.message}`);
      try {
        return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'opencode';
      } catch {
        return false;
      }
    },
    10000,
  );
  fs.writeFileSync(manifest.fakePidFile, String(pid), 'utf8');
  return pid;
}

async function killFakeAndVerifyGone(pidFilePath) {
  const child = fakeChild;
  if (!child || !child.pid) {
    throw new Error('No tracked fake opencode child to kill');
  }
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  let exitInfo = { code: child.exitCode, signal: child.signalCode };
  if (!alreadyExited) {
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Circuit breaker: fake process ${pid} did not exit within 10s`));
      }, 10000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    child.kill('SIGKILL');
    exitInfo = await exitPromise;
  }
  fakeChild = null;
  fs.rmSync(pidFilePath, { force: true });
  await waitFor(
    `process.kill(${pid}, 0) throws ESRCH`,
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    },
    10000,
  );
  return { pid, ...exitInfo };
}

function isDialogOpen(client, selector) {
  return client.execute('return Boolean(document.querySelector(arguments[0])?.open);', selector);
}

function readDialogError(client, selector) {
  return client.execute(
    `
    const d = document.querySelector(arguments[0]);
    if (!d || !d.open) return null;
    const visible = Array.from(d.querySelectorAll('.dialog__error, [role="alert"]'))
      .filter((el) => !el.hidden)
      .map((el) => (el.textContent || '').trim())
      .filter(Boolean);
    return visible.join(' | ') || null;
    `,
    selector,
  );
}

async function closeDialogIfOpen(client, selector, cancelLabel = '取消') {
  if (await isDialogOpen(client, selector)) {
    await client.clickButton(selector, cancelLabel);
    await waitFor(`${selector} closed`, async () => !(await isDialogOpen(client, selector)), 10000);
  }
}

async function waitAppReady(client, expectedRoot) {
  await waitFor(
    `top bar root path equals ${expectedRoot}`,
    async () => {
      const text = await client.execute(
        'return (document.querySelector(".top-bar__root-path")?.textContent || "").trim();',
      );
      return text === expectedRoot;
    },
    30000,
  );
  await waitFor(
    'status bar shows ready (not busy)',
    async () => {
      const text = await client.execute(
        'return (document.querySelector(".status-bar__main")?.textContent || "").trim();',
      );
      return text.startsWith('就绪');
    },
    30000,
  );
}

async function presetNames(client) {
  return client.execute(
    'return Array.from(document.querySelectorAll(".rail__list .preset-item .preset-item__name")).map((e) => (e.textContent || "").trim());',
  );
}

function countConfigBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return { total: 0, baselineMatches: 0 };
  let total = 0;
  let baselineMatches = 0;
  for (const name of fs.readdirSync(backupDir)) {
    const full = path.join(backupDir, name);
    if (fs.statSync(full).isFile()) total += 1;
  }
  return { total, baselineMatches, files: fs.readdirSync(backupDir).filter((n) => fs.statSync(path.join(backupDir, n)).isFile()) };
}

function baselineBackupCount(backupDir, baselineContent) {
  if (!fs.existsSync(backupDir)) return 0;
  let count = 0;
  for (const name of fs.readdirSync(backupDir)) {
    const full = path.join(backupDir, name);
    if (!fs.statSync(full).isFile()) continue;
    try {
      if (fs.readFileSync(full, 'utf8') === baselineContent) count += 1;
    } catch {
      // Ignore unreadable file during retry.
    }
  }
  return count;
}

async function handleDeleteWarningIfOpen(client) {
  if (await isDialogOpen(client, '#chat-delete-warning')) {
    await client.clickButton('#chat-delete-warning', '我已知晓，继续');
    await waitFor('first-use delete warning closed', async () => !(await isDialogOpen(client, '#chat-delete-warning')), 10000);
    return true;
  }
  return false;
}

function readDeleteConfirmState(client) {
  return client.execute(
    `
    const d = document.querySelector('#chat-delete-dialog');
    if (!d || !d.open) return null;
    const btn = Array.from(d.querySelectorAll('.dialog__actions button')).find((b) => {
      const label = (b.querySelector('.btn__label')?.textContent || '').trim();
      return label.startsWith('确认删除');
    });
    if (!btn) return null;
    const blocked = Array.from(d.querySelectorAll('.dialog__error')).find((el) => !el.hasAttribute('role'));
    return {
      disabled: btn.disabled,
      label: (btn.querySelector('.btn__label')?.textContent || '').trim(),
      blockedHidden: blocked ? blocked.hidden : true,
      blockedText: blocked ? (blocked.textContent || '').trim() : '',
    };
    `,
  );
}

async function clickDeleteConfirm(client) {
  return waitFor('enabled delete confirm button', async () => {
    const ref = await client.execute(`
      const d = document.querySelector('#chat-delete-dialog');
      if (!d || !d.open) return null;
      return Array.from(d.querySelectorAll('.dialog__actions button')).find((b) => {
        const label = (b.querySelector('.btn__label')?.textContent || '').trim();
        return label.startsWith('确认删除') && !b.disabled;
      }) || null;
    `);
    if (!ref) return false;
    const id = typeof ref === 'string' ? ref : ref['element-6066-11e4-a52e-4f735466cecf'] || ref.ELEMENT;
    if (!id) return false;
    await client.clickEl(id);
    return true;
  });
}

// S1: package launch paths, auto-import preset, create/save/apply preset, backup, restore cancel & confirm.
async function scenarioS1(client, assertions) {
  const manifest = readManifest();
  await waitAppReady(client, manifest.dataRoot);

  const settings = JSON.parse(fs.readFileSync(manifest.settingsFile, 'utf8'));
  assertStep(
    assertions,
    settings.targets.omo === manifest.omoTargetSetting && settings.targets.opencode === manifest.opencodeTarget,
    `Auto-created ${manifest.settingsFile} has targets.omo=${JSON.stringify(settings.targets.omo)} and targets.opencode=${JSON.stringify(settings.targets.opencode)}`,
  );

  const webviewDir = path.join(manifest.dataRoot, 'data', 'webview');
  assertStep(
    assertions,
    fs.existsSync(webviewDir) && fs.statSync(webviewDir).isDirectory(),
    `WebView data directory exists: ${webviewDir}`,
  );

  const rootDisplay = await client.execute(
    'return (document.querySelector(".top-bar__root-path")?.textContent || "").trim();',
  );
  assertStep(assertions, rootDisplay === manifest.dataRoot, `DOM .top-bar__root-path displays ${rootDisplay}`);

  const initialPresets = await presetNames(client);
  assertStep(
    assertions,
    initialPresets.includes('当前 OpenCode'),
    `Startup auto-imported preset "当前 OpenCode" present in .rail__list (presets: ${JSON.stringify(initialPresets)})`,
  );

  const presetName = 'S1 Linux QA Preset';
  const presetContent = '{"model":"openai/gpt-4.1","linuxQa":true,"items":[1,2,3]}\n';

  await client.clickButton('.rail', '新建预设');
  await waitFor('new preset editor ready', async () => {
    return client.execute(
      `
      const title = (document.querySelector('#editor-title')?.textContent || '').trim();
      const name = document.querySelector('#preset-name');
      return title === '新建预设' && name && !name.readOnly;
      `,
    );
  });
  await client.setInputValue('#preset-name', presetName);
  await client.setInputValue('#preset-target', 'opencode');
  await client.setInputValue('#preset-description', 'Linux GUI E2E S1 preset');
  await client.setInputValue('#preset-content', presetContent);

  const backupDir = path.join(manifest.dataRoot, 'backups');
  const backupsBefore = countConfigBackups(backupDir);
  const baselineBackupsBefore = baselineBackupCount(backupDir, manifest.opencodeBaseline);

  await client.clickButton('.editor__actions', '保存');
  await waitFor('preset saved banner and enabled apply button', async () => {
    return client.execute(
      `
      const banner = document.querySelector('.banner[data-tone="success"]');
      const apply = Array.from(document.querySelectorAll('.editor__actions button')).find((b) => (b.querySelector('.btn__label')?.textContent || '').trim() === '应用');
      return Boolean(banner && apply && !apply.disabled);
      `,
    );
  });
  const namesAfterSave = await presetNames(client);
  assertStep(
    assertions,
    namesAfterSave.includes(presetName),
    `New preset "${presetName}" saved and visible in preset list DOM`,
  );

  await client.clickButton('.editor__actions', '应用');
  await waitFor('apply confirmation dialog open', async () => isDialogOpen(client, '#confirm-dialog'));
  const applyTitle = await client.execute('return document.querySelector("#confirm-title")?.textContent || "";');
  assertStep(assertions, applyTitle.trim() === '应用预设？', `Apply confirmation dialog shown with title "${applyTitle.trim()}"`);
  await client.clickButton('#confirm-dialog', '应用');

  await waitFor('preset bytes written to target, success banner and active badge', async () => {
    const content = fs.existsSync(manifest.opencodeTarget) ? fs.readFileSync(manifest.opencodeTarget, 'utf8') : null;
    if (content !== presetContent) return false;
    return client.execute(
      `
      const banner = document.querySelector('.banner[data-tone="success"]');
      const badge = document.querySelector('.editor__title-row .badge--active');
      const dialogClosed = !document.querySelector('#confirm-dialog')?.open;
      return Boolean(banner && dialogClosed && badge && !badge.hidden);
      `,
    );
  });
  assertStep(
    assertions,
    fs.readFileSync(manifest.opencodeTarget, 'utf8') === presetContent,
    `Host OpenCode target file content exactly equals entered preset string (${Buffer.byteLength(presetContent)} bytes)`,
  );
  assertStep(assertions, true, 'Success banner and "当前生效" active badge visible in DOM after apply');

  await waitFor('baseline backup file written', () => {
    const after = baselineBackupCount(backupDir, manifest.opencodeBaseline);
    return after >= 1 && after - baselineBackupsBefore >= 1 && countConfigBackups(backupDir).total - backupsBefore.total >= 1;
  });
  const backupsAfter = countConfigBackups(backupDir);
  const baselineBackupsAfter = baselineBackupCount(backupDir, manifest.opencodeBaseline);
  assertStep(
    assertions,
    true,
    `Backup files in ${backupDir} contain exact baseline bytes and increased (${baselineBackupsBefore} -> ${baselineBackupsAfter} matching baseline, total ${backupsBefore.total} -> ${backupsAfter.total})`,
  );
  await client.screenshot('s1-after-apply', EVIDENCE_DIR);

  const dirtyContent = '{"model":"external/dirty"}\n';
  fs.writeFileSync(manifest.opencodeTarget, dirtyContent, 'utf8');
  await client.clickSelector('button[aria-label="刷新目标内容"]');
  await waitFor('refresh completed and active badge cleared', async () => {
    const ready = await client.execute(
      `
      const status = (document.querySelector('.status-bar__main')?.textContent || '').trim();
      const badge = document.querySelector('.editor__title-row .badge--active');
      const refresh = document.querySelector('button[aria-label="刷新目标内容"]');
      const restore = document.querySelector('button[aria-label="还原至原配置"]');
      return status.startsWith('就绪') && refresh && !refresh.disabled && restore && !restore.disabled && (!badge || badge.hidden);
      `,
    );
    return ready && fs.readFileSync(manifest.opencodeTarget, 'utf8') === dirtyContent;
  });

  await client.clickSelector('button[aria-label="还原至原配置"]');
  await waitFor('restore confirmation dialog open', async () => isDialogOpen(client, '#confirm-dialog'));
  await client.clickButton('#confirm-dialog', '取消');
  await waitFor('restore dialog closed after cancel', async () => !(await isDialogOpen(client, '#confirm-dialog')));
  assertStep(
    assertions,
    fs.readFileSync(manifest.opencodeTarget, 'utf8') === dirtyContent,
    'Cancel in "还原至原配置？" dialog left dirty target bytes unchanged',
  );

  await client.clickSelector('button[aria-label="还原至原配置"]');
  await waitFor('restore confirmation dialog reopened', async () => isDialogOpen(client, '#confirm-dialog'));
  await client.clickButton('#confirm-dialog', '还原');
  await waitFor('launch baseline restored exactly to OpenCode target', async () => {
    if (fs.readFileSync(manifest.opencodeTarget, 'utf8') !== manifest.opencodeBaseline) return false;
    if (await isDialogOpen(client, '#confirm-dialog')) return false;
    return client.execute(`return Boolean(document.querySelector('.banner[data-tone="success"]'));`);
  });
  assertStep(
    assertions,
    fs.readFileSync(manifest.opencodeTarget, 'utf8') === manifest.opencodeBaseline,
    `Confirmed restore reverted target file to exact launch baseline string including JSONC comment and trailing newline (${Buffer.byteLength(manifest.opencodeBaseline)} bytes)`,
  );
  assertStep(
    assertions,
    fs.readFileSync(manifest.omoResolvedPath, 'utf8') === manifest.omoBaseline,
    'OMO target baseline also restored to exact launch bytes',
  );
  await client.screenshot('s1-after-restore', EVIDENCE_DIR);
}

// S2: case-only distinct target paths save & restore via UI; invalid JSON preset rejected without side effects.
async function scenarioS2(client, assertions) {
  const manifest = readManifest();
  await waitAppReady(client, manifest.dataRoot);

  const caseOpenCode = path.join(manifest.qaDir, 'targets', 'CaseTarget.json');
  const caseOmo = path.join(manifest.qaDir, 'targets', 'casetarget.json');
  assertStep(
    assertions,
    caseOpenCode.toLowerCase() === caseOmo.toLowerCase() && caseOpenCode !== caseOmo,
    `Two target paths differ only in case: ${caseOpenCode} vs ${caseOmo}`,
  );

  async function saveSettingsViaUi(openCodePath, omoPath) {
    await client.clickSelector('button[aria-label="设置"]');
    await waitFor('settings dialog open and editable', async () => {
      return client.execute('return Boolean(document.querySelector("#settings-dialog")?.open && !document.querySelector("#settings-opencode")?.readOnly);');
    });
    await client.setInputValue('#settings-opencode', openCodePath);
    await client.setInputValue('#settings-omo', omoPath);
    await client.clickButton('#settings-dialog', '保存设置');
    await waitFor('settings dialog closes (saved without error)', async () => {
      const err = await readDialogError(client, '#settings-dialog');
      if (err) throw new Error(`Settings dialog error: ${err}`);
      return !(await isDialogOpen(client, '#settings-dialog'));
    });
  }

  await saveSettingsViaUi(caseOpenCode, caseOmo);
  const savedCase = JSON.parse(fs.readFileSync(manifest.settingsFile, 'utf8'));
  assertStep(
    assertions,
    savedCase.targets.opencode === caseOpenCode && savedCase.targets.omo === caseOmo,
    `Saved settings JSON on disk preserves exact case-only paths: opencode=${savedCase.targets.opencode}, omo=${savedCase.targets.omo}`,
  );

  await saveSettingsViaUi(manifest.opencodeTarget, manifest.omoTargetSetting);
  const savedOriginal = JSON.parse(fs.readFileSync(manifest.settingsFile, 'utf8'));
  assertStep(
    assertions,
    savedOriginal.targets.opencode === manifest.opencodeTarget && savedOriginal.targets.omo === manifest.omoTargetSetting,
    'Settings restored via UI back to original OpenCode and OMO target paths',
  );

  const backupDir = path.join(manifest.dataRoot, 'backups');
  const backupsBefore = countConfigBackups(backupDir).total;

  await client.clickButton('.rail', '新建预设');
  await waitFor('S2 new preset editor open', async () => {
    return client.execute('return (document.querySelector("#editor-title")?.textContent || "").trim() === "新建预设";');
  });
  await client.setInputValue('#preset-name', 'S2 Invalid JSON Preset');
  await client.setInputValue('#preset-target', 'opencode');
  await client.setInputValue('#preset-content', '{"broken": ');
  const jsonStatus = await waitFor('invalid JSON status indicator in #json-status', async () => {
    return client.execute(
      `
      const el = document.querySelector('#json-status[data-tone="error"]');
      const text = el ? (el.textContent || '').trim() : '';
      return text.length > 0 ? text : false;
      `,
    );
  });
  assertStep(assertions, true, `Editor JSON status shows error tone text: "${jsonStatus}"`);

  await client.clickButton('.editor__actions', '保存');
  const bannerText = await waitFor('error banner shown for rejected preset save', async () => {
    return client.execute(
      `
      const b = document.querySelector('.banner[data-tone="error"] .banner__message');
      const text = b ? (b.textContent || '').trim() : '';
      return text.includes('无法保存') ? text : false;
      `,
    );
  });
  assertStep(assertions, true, `Invalid JSON save rejected with error banner: "${bannerText}"`);

  const namesAfterInvalid = await presetNames(client);
  assertStep(assertions, !namesAfterInvalid.includes('S2 Invalid JSON Preset'), 'Invalid preset was NOT persisted into preset list');
  assertStep(
    assertions,
    fs.readFileSync(manifest.opencodeTarget, 'utf8') === manifest.opencodeBaseline,
    'Host OpenCode target file bytes unchanged after invalid JSON save attempt',
  );
  const backupsAfter = countConfigBackups(backupDir).total;
  assertStep(assertions, backupsAfter === backupsBefore, `Backup file count unchanged (${backupsBefore} -> ${backupsAfter})`);
  assertStep(
    assertions,
    true,
    `POSIX symlink referent update and 0600 permission preservation are verified by Rust integration test ${manifest.posixAtomicTest} in the ubuntu-22.04 cargo test step`,
  );
  await client.screenshot('s2-invalid-json', EVIDENCE_DIR);
}

// S3: fake CLI DB discovery, running process blocks delete, kill fake PID, warning + backup + confirmed delete.
async function scenarioS3(client, assertions) {
  const manifest = readManifest();
  await waitAppReady(client, manifest.dataRoot);

  assertStep(assertions, !process.env.OPENCODE_DB, 'OPENCODE_DB environment variable is unset in E2E harness environment');
  const fakePid = await startFakeOpenCode(manifest);
  assertStep(assertions, true, `Spawned fake running OpenCode process via symlink to /bin/sleep: pid=${fakePid} with /proc/${fakePid}/comm == "opencode"`);

  await client.clickSelector('button[aria-label="聊天记录"]');
  await waitFor('chat dialog opened', async () => isDialogOpen(client, '#chat-dialog'));

  const inputPath = await waitFor(
    'chat DB auto-discovered from opencode db path CLI',
    async () => {
      const val = await client.execute('return document.querySelector("#chat-db-path")?.value || "";');
      if (!val) return false;
      if (val === manifest.syntheticDbPath || val === manifest.syntheticDbCanonical) return val;
      const real = safeRealpath(val);
      return real === manifest.syntheticDbCanonical ? val : false;
    },
    30000,
  );
  assertStep(
    assertions,
    path.resolve(inputPath) !== path.resolve(manifest.defaultDbPath),
    `#chat-db-path auto-populated with non-default synthetic DB path from "opencode db path": ${inputPath}`,
  );

  await waitFor('both fixture session titles visible in chat session list DOM', async () => {
    const text = await client.execute('return document.querySelector(".chat-list")?.textContent || "";');
    return text.includes(manifest.deleteSessionTitle) && text.includes(manifest.survivorSessionTitle);
  });
  assertStep(
    assertions,
    true,
    `Chat list DOM contains both fixture session titles "${manifest.deleteSessionTitle}" and "${manifest.survivorSessionTitle}"`,
  );

  const selectInfo = await client.execute(
    `
    const sel = document.querySelector('select[aria-label="检测到的聊天数据库"]');
    if (!sel) return null;
    return { hidden: sel.hidden, values: Array.from(sel.options).map((o) => o.value) };
    `,
  );
  assertStep(
    assertions,
    Boolean(selectInfo && !selectInfo.hidden && selectInfo.values.includes(inputPath)),
    `Discovery select (aria-label="检测到的聊天数据库") lists discovered path: ${JSON.stringify(selectInfo?.values ?? [])}`,
  );

  const logLines = fs.existsSync(manifest.fakeLogPath)
    ? fs.readFileSync(manifest.fakeLogPath, 'utf8').split('\n').filter(Boolean)
    : [];
  const dbPathCalls = logLines.map((line) => line.split('\t')[0]).filter((args) => args === 'db path');
  assertStep(
    assertions,
    dbPathCalls.length >= 1 && !logLines.some((line) => line.split('\t')[0].startsWith('/C')),
    `Fake opencode CLI log proves direct invocation "db path" (no cmd /C wrapper): ${dbPathCalls.length} matching line(s)`,
  );
  await client.screenshot('s3-chat-discovered', EVIDENCE_DIR);

  await client.clickSelector(`.chat-item[data-session-id="${manifest.deleteSessionId}"]`);
  await waitFor('delete target session selected and delete action enabled', async () => {
    return client.execute(
      `
      const row = document.querySelector('.chat-item[data-session-id="${manifest.deleteSessionId}"]');
      const del = document.querySelector('#chat-dialog .chat-delete-action');
      return Boolean(row && row.getAttribute('aria-pressed') === 'true' && del && !del.disabled);
      `,
    );
  });

  await client.clickSelector('#chat-dialog .chat-delete-action');
  await waitFor('delete warning or preview dialog opens', async () => {
    return (await isDialogOpen(client, '#chat-delete-warning')) || (await isDialogOpen(client, '#chat-delete-dialog'));
  });
  const warningShownOnFirst = await handleDeleteWarningIfOpen(client);
  assertions.push(`First delete click handled first-use warning modal (#chat-delete-warning shown=${warningShownOnFirst})`);
  await waitFor('delete preview dialog open while fake process running', async () => isDialogOpen(client, '#chat-delete-dialog'));

  const blockedState = await waitFor('blocked delete preview state', async () => {
    const state = await readDeleteConfirmState(client);
    return state && state.disabled && state.blockedText.includes('正在运行') && !state.blockedHidden ? state : false;
  });
  assertStep(
    assertions,
    blockedState.blockedText.includes('已阻止删除') && blockedState.label === '确认删除并备份' && blockedState.disabled,
    `Delete blocked while fake opencode runs: blocked banner "${blockedState.blockedText}", confirm button "${blockedState.label}" disabled=${blockedState.disabled}`,
  );
  const s3DomDiag = await client.execute(`
    const d = document.querySelector('#chat-delete-dialog');
    const dr = d ? d.getBoundingClientRect() : null;
    const els = Array.from(document.querySelectorAll('#chat-delete-dialog, #chat-delete-dialog *'));
    const scrollables = els.filter((el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1 || ['auto', 'scroll'].includes(getComputedStyle(el).overflowY) || ['auto', 'scroll'].includes(getComputedStyle(el).overflowX)).map((el) => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, cls: String(el.className), overflowX: getComputedStyle(el).overflowX, overflowY: getComputedStyle(el).overflowY, clientW: el.clientWidth, clientH: el.clientHeight, scrollW: el.scrollWidth, scrollH: el.scrollHeight, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
    });
    const sel = window.getSelection();
    const selRects = sel ? Array.from({ length: sel.rangeCount }, (_, i) => { const r = sel.getRangeAt(i).getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }) : [];
    const active = document.activeElement;
    return {
      innerW: window.innerWidth, innerH: window.innerHeight,
      screenX: window.screenX, screenY: window.screenY,
      screenOuterW: window.outerWidth, screenOuterH: window.outerHeight,
      dialogRect: dr ? [Math.round(dr.x), Math.round(dr.y), Math.round(dr.width), Math.round(dr.height)] : null,
      underlyingChatList: (() => {
        const el = document.querySelector('#chat-dialog .chat-list');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], clientW: el.clientWidth, offsetW: el.offsetWidth, scrollH: el.scrollHeight, clientH: el.clientHeight };
      })(),
      scrollables, selRangeCount: sel ? sel.rangeCount : 0, selIsCollapsed: sel ? sel.isCollapsed : null, selRects,
      activeTag: active ? active.tagName : null, activeId: active ? active.id : null, activeCls: active ? String(active.className) : null,
    };
  `);
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, `s3-blocked-dom-diag-${process.env.E2E_MODE === 'wayland' ? 'wayland' : 'x11'}.json`),
    `${JSON.stringify(s3DomDiag, null, 2)}\n`,
    'utf8',
  );
  await client.execute('if (window.getSelection()) window.getSelection().removeAllRanges(); return true;');
  await client.screenshot('s3-blocked-running', EVIDENCE_DIR);

  const killInfo = await killFakeAndVerifyGone(manifest.fakePidFile);
  assertStep(
    assertions,
    true,
    `Killed ONLY fake process pid=${killInfo.pid} (exit code=${killInfo.code}, signal=${killInfo.signal}), removed pid file, verified ESRCH via process.kill(pid, 0)`,
  );

  await closeDialogIfOpen(client, '#chat-delete-dialog', '取消');
  await waitFor('chat controls idle before re-preview', async () => {
    return client.execute('const b = document.querySelector("#chat-dialog .chat-delete-action"); return Boolean(b && !b.disabled);');
  });
  await client.clickSelector('#chat-dialog .chat-delete-action');
  await handleDeleteWarningIfOpen(client);
  await waitFor('delete preview confirm button enabled after fake process exit', async () => {
    const state = await readDeleteConfirmState(client);
    if (state && state.disabled === false) return true;
    const err = await readDialogError(client, '#chat-dialog');
    if (err) throw new Error(`Chat status error after re-preview: ${err}`);
    return false;
  });
  const readyState = await readDeleteConfirmState(client);
  assertStep(
    assertions,
    readyState && readyState.blockedHidden && !readyState.disabled,
    `After killing fake process, delete preview unblocked (blockedHidden=${readyState?.blockedHidden}, disabled=${readyState?.disabled})`,
  );

  await client.execute(
    `
    const cb = document.querySelector('#chat-delete-backup');
    if (cb && !cb.checked) {
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return cb ? cb.checked : false;
    `,
  );
  const backupChecked = await client.execute('return Boolean(document.querySelector("#chat-delete-backup")?.checked);');
  const checkedState = await readDeleteConfirmState(client);
  assertStep(
    assertions,
    backupChecked && checkedState?.label === '确认删除并备份',
    `"删除前备份" (#chat-delete-backup) checkbox checked and confirm label is "${checkedState?.label}"`,
  );

  await clickDeleteConfirm(client);
  await handleDeleteWarningIfOpen(client);

  await waitFor('deleted session removed from DOM list while survivor remains', async () => {
    const status = await client.execute(
      `
      const d = document.querySelector('#chat-delete-dialog');
      if (d && d.open) return { state: 'open' };
      const deletedRow = document.querySelector('.chat-item[data-session-id="${manifest.deleteSessionId}"]');
      const survivorRow = document.querySelector('.chat-item[data-session-id="${manifest.survivorSessionId}"]');
      return { state: deletedRow ? 'row-still-present' : survivorRow ? 'done' : 'list-reloading' };
      `,
    );
    if (status.state === 'open') {
      const err = await readDialogError(client, '#chat-delete-dialog');
      if (err) throw new Error(`Delete dialog error: ${err}`);
      return false;
    }
    return status.state === 'done';
  }, 30000);
  assertStep(
    assertions,
    true,
    'Deleted session row removed from DOM (.chat-item[data-session-id]) and survivor row s2-survivor still present',
  );

  const verifyOut = runPython([
    VERIFY_CHAT_DB_PY,
    manifest.syntheticDbPath,
    manifest.deleteSessionId,
    manifest.survivorSessionId,
    path.join(manifest.dataRoot, 'backups', 'chat'),
    manifest.survivorPartText,
  ]);
  assertions.push(`Host SQLite verification (verify_chat_db.py) passed: ${verifyOut}`);
  console.log(`  [PASS] Host SQLite verification: ${verifyOut}`);
  await client.screenshot('s3-after-delete', EVIDENCE_DIR);
}

// S4: model list dialog auto-loads fake CLI models, refresh invokes --refresh, env/cwd assertions.
async function scenarioS4(client, assertions) {
  const manifest = readManifest();
  await waitAppReady(client, manifest.dataRoot);

  const settings = JSON.parse(fs.readFileSync(manifest.settingsFile, 'utf8'));
  const raw = settings.targets.opencode;
  let expectedConfig;
  if (raw.startsWith('~/')) {
    expectedConfig = path.join(process.env.HOME, raw.slice(2));
  } else if (raw.startsWith('/')) {
    expectedConfig = raw;
  } else {
    expectedConfig = path.resolve(manifest.dataRoot, raw);
  }
  assertStep(
    assertions,
    expectedConfig === manifest.opencodeTarget && fs.existsSync(expectedConfig),
    `Resolved settings OpenCode target path for OPENCODE_CONFIG check: ${expectedConfig}`,
  );

  await client.clickSelector('button[aria-label="模型列表"]');
  await waitFor('models dialog opened', async () => isDialogOpen(client, '#models-dialog'));

  const visibleIds = await waitFor('all 3 model IDs rendered in .model-entry__id', async () => {
    const ids = await client.execute(
      'return Array.from(document.querySelectorAll("#models-dialog .model-entry__id")).map((e) => (e.textContent || "").trim());',
    );
    return manifest.modelIds.every((id) => ids.includes(id)) ? ids : false;
  }, 30000);
  assertStep(
    assertions,
    true,
    `Models dialog DOM .model-entry__id contains all 3 expected model IDs: ${JSON.stringify(visibleIds)}`,
  );

  const scopeText = await client.execute('return (document.querySelector("#models-dialog .model-scope__path")?.textContent || "").trim();');
  assertStep(
    assertions,
    scopeText.includes(manifest.dataRoot),
    `Models dialog scope directory DOM shows app data root cwd: "${scopeText}"`,
  );

  const logBeforeRefresh = fs.readFileSync(manifest.fakeLogPath, 'utf8').split('\n').filter(Boolean);
  const initialModelCalls = logBeforeRefresh.filter((line) => line.split('\t')[0] === 'models');
  assertStep(assertions, initialModelCalls.length >= 1, `Auto-load on dialog open ran "opencode models" (${initialModelCalls.length} cached-list call(s) logged)`);

  const refreshLabel = await client.execute(
    '(document.querySelector("#models-dialog .model-tools button")?.querySelector(".btn__label")?.textContent || "").trim()',
  );
  await client.clickSelector('#models-dialog .model-tools button');
  await waitFor('fake CLI invoked with "models --refresh"', () => {
    if (!fs.existsSync(manifest.fakeLogPath)) return false;
    return fs
      .readFileSync(manifest.fakeLogPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .some((line) => line.split('\t')[0] === 'models --refresh');
  }, 30000);
  assertions.push(`Clicked models dialog refresh button (source label "${refreshLabel}", selector #models-dialog .model-tools button) and observed "models --refresh" in fake CLI log`);

  const entries = fs
    .readFileSync(manifest.fakeLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [args = '', config = '', cwd = ''] = line.split('\t');
      return { args, config, cwd };
    });
  const modelRuns = entries.filter((entry) => entry.args === 'models' || entry.args === 'models --refresh');
  assertStep(assertions, modelRuns.length >= 2, `Fake CLI log recorded at least 2 model invocations (got ${modelRuns.length})`);
  assertStep(
    assertions,
    modelRuns.every((entry) => entry.config === expectedConfig),
    `Every model CLI invocation has OPENCODE_CONFIG == ${expectedConfig}`,
  );
  assertStep(
    assertions,
    modelRuns.every((entry) => entry.cwd === manifest.dataRoot),
    `Every model CLI invocation has working directory (cwd) == ${manifest.dataRoot} (engine.model_context root)`,
  );
  await client.screenshot('s4-models', EVIDENCE_DIR);
}

function swayIpc(args) {
  return execFileSync('swaymsg', args, {
    env: process.env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function swayTree() {
  return JSON.parse(swayIpc(['-t', 'get_tree']));
}

function collectTreeNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const key of ['nodes', 'floating_nodes']) {
    if (Array.isArray(node[key])) {
      for (const child of node[key]) collectTreeNodes(child, out);
    }
  }
  return out;
}

function findAppTreeNode(tree, pid) {
  const nodes = collectTreeNodes(tree);
  return (
    nodes.find((n) => (n.name === 'OMO Config Switcher' || n.title === 'OMO Config Switcher') && Number(n.pid) === Number(pid)) ||
    nodes.find((n) => n.app_id && Number(n.pid) === Number(pid)) ||
    null
  );
}

async function placeWaylandWindowForScreenshots() {
  const outputs = JSON.parse(swayIpc(['-t', 'get_outputs']));
  const outRect = outputs[0].rect;
  const node = await waitFor('Wayland app window present in Sway tree for placement', async () => {
    const appPids = switcherAppPids();
    return appPids.length > 0 ? findAppTreeNode(swayTree(), appPids[0]) : false;
  }, 15000);
  swayIpc([`[con_id=${node.id}]`, 'floating', 'enable']);
  swayIpc([`[con_id=${node.id}]`, 'resize', 'set', '1080', '640']);
  swayIpc([`[con_id=${node.id}]`, 'move', 'absolute', 'position', '60', '45']);
  return waitFor(
    'floating window placed with titlebar inside compositor output',
    async () => {
      const candidate = findAppTreeNode(swayTree(), node.pid || switcherAppPids()[0]);
      if (!candidate || !candidate.deco_rect || !candidate.rect) return false;
      const r = candidate.rect;
      const d = candidate.deco_rect;
      const fits =
        d.y >= 0 &&
        r.y >= 0 &&
        d.height >= 15 &&
        r.y + r.height <= outRect.height &&
        r.x + r.width <= outRect.width;
      return fits ? candidate : false;
    },
    15000,
  );
}
async function scenarioW1(client, assertions) {
  const manifest = readManifest();
  const waylandDisplay = process.env.WAYLAND_DISPLAY || '';
  assertStep(
    assertions,
    process.env.GDK_BACKEND === 'wayland' && waylandDisplay.length > 0 && !process.env.DISPLAY,
    `Pure Wayland environment: GDK_BACKEND=${process.env.GDK_BACKEND}, WAYLAND_DISPLAY=${waylandDisplay}, DISPLAY unset`,
  );
  await waitAppReady(client, manifest.dataRoot);

  const appPids = switcherAppPids();
  assertStep(assertions, appPids.length > 0, `Running switcher app PIDs: ${JSON.stringify(appPids)}`);
  const appPid = appPids[0];
  const maps = fs.readFileSync(`/proc/${appPid}/maps`, 'utf8');
  assertStep(
    assertions,
    maps.includes('libwayland-client.so'),
    `/proc/${appPid}/maps loads native libwayland-client.so`,
  );
  const environEntries = fs
    .readFileSync(`/proc/${appPid}/environ`, 'utf8')
    .split('\0')
    .filter(Boolean);
  const appDisplayVars = environEntries.filter((entry) => entry.startsWith('DISPLAY='));
  assertStep(
    assertions,
    appDisplayVars.length === 0 &&
      environEntries.includes(`WAYLAND_DISPLAY=${waylandDisplay}`) &&
      environEntries.includes('GDK_BACKEND=wayland'),
    `App /proc/${appPid}/environ has WAYLAND_DISPLAY=${waylandDisplay} and GDK_BACKEND=wayland, and no DISPLAY variable`,
  );

  const tree = swayTree();
  const allNodes = collectTreeNodes(tree);
  const xwaylandNodes = allNodes.filter((n) => n.shell === 'xwayland');
  assertStep(
    assertions,
    xwaylandNodes.length === 0,
    `Sway tree has 0 xwayland shell surfaces (XWayland disabled: xwaylandNodes=${xwaylandNodes.length})`,
  );

  let node = findAppTreeNode(tree, appPid);
  assertStep(
    assertions,
    node !== null && node.shell === 'xdg_shell' && (node.window === null || node.window === undefined),
    `App window is native Wayland xdg_shell surface (shell=${node && node.shell}, x11WindowId=${node ? node.window : 'missing'}, con_id=${node && node.id}, pid=${node && node.pid})`,
  );
  assertStep(
    assertions,
    typeof node.app_id === 'string' && node.app_id.length > 0,
    `Wayland app_id is non-empty: ${JSON.stringify(node.app_id)}`,
  );
  node = await placeWaylandWindowForScreenshots();
  const outRect = JSON.parse(swayIpc(['-t', 'get_outputs']))[0].rect;
  assertStep(
    assertions,
    (node.name === 'OMO Config Switcher' || node.title === 'OMO Config Switcher') &&
      node.deco_rect.height >= 15 &&
      node.deco_rect.y >= 0,
    `Wayland window titlebar decoration rect (${node.deco_rect.width}x${node.deco_rect.height} at y=${node.deco_rect.y}) is inside compositor output (${outRect.width}x${outRect.height}) and titled "${node.name || node.title}"`,
  );
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, 'wayland-w1-window-node.json'),
    `${JSON.stringify(node, null, 2)}\n`,
    'utf8',
  );

  assertStep(
    assertions,
    node.border === 'normal',
    `Sway server-side decorations enabled for window (border=${JSON.stringify(node.border)})`,
  );
  const desktopDir = '/usr/share/applications';
  const desktopFiles = fs
    .readdirSync(desktopDir)
    .filter((name) => name.endsWith('.desktop') && /omo|OMO/.test(name));
  const expectedDesktop = 'omo-config-switcher.desktop';
  const expectedDesktopPath = path.join(desktopDir, expectedDesktop);
  const desktopRaw = fs.existsSync(expectedDesktopPath) ? fs.readFileSync(expectedDesktopPath, 'utf8') : '';
  assertStep(
    assertions,
    desktopFiles.length === 1 &&
      desktopFiles[0] === expectedDesktop &&
      expectedDesktop.replace(/\.desktop$/, '') === node.app_id &&
      desktopRaw.includes('Name=OMO Config Switcher\n') &&
      desktopRaw.includes('StartupWMClass=omo-config-switcher\n') &&
      desktopRaw.includes('Icon=omo-config-switcher\n') &&
      fs.existsSync('/usr/share/icons/hicolor/64x64/apps/omo-config-switcher.png'),
    `Single .desktop file matches Wayland app_id: ${expectedDesktop} (app_id=${JSON.stringify(node.app_id)}), Name=OMO Config Switcher, icon installed`,
  );

  await client.screenshot('w1-native-wayland-window', EVIDENCE_DIR);
  const grimFile = path.join(EVIDENCE_DIR, 'screenshots', 'wayland', 'w1-native-wayland-window-wayland.png');
  assertStep(
    assertions,
    fs.existsSync(grimFile) && fs.statSync(grimFile).size > 1000,
    `grim compositor screenshot exists and is non-trivial (${fs.existsSync(grimFile) ? fs.statSync(grimFile).size : 0} bytes): ${grimFile}`,
  );
  const png = fs.readFileSync(grimFile);
  const pngWidth = png.readUInt32BE(16);
  const pngHeight = png.readUInt32BE(20);
  assertStep(
    assertions,
    png.subarray(1, 4).toString('ascii') === 'PNG' && pngWidth >= 640 && pngHeight >= 480,
    `grim screenshot is a valid PNG with real compositor resolution ${pngWidth}x${pngHeight}`,
  );

  await client.clickButton('.rail', '新建预设');
  await waitFor('W1 new preset editor ready', async () => {
    return client.execute(
      `const name = document.querySelector('#preset-name'); return Boolean(name && !name.readOnly);`,
    );
  });
  await client.setInputValue('#preset-target', 'opencode');
  await client.setInputValue('#preset-content', '{"waylandKey":true}\n');
  await client.setInputValue('#preset-name', 'Wayland CtrlS Saved');
  swayIpc([`[con_id=${node.id}]`, 'focus']);
  await client.execute('if (document.activeElement) document.activeElement.blur(); return true;');

  const wtypeBin = process.env.WTYPE_BIN || '/usr/bin/wtype';
  execFileSync(wtypeBin, ['-M', 'ctrl', 's', '-m', 'ctrl'], {
    env: process.env,
    stdio: 'pipe',
    timeout: 10000,
  });
  const presetsJsonPath = path.join(manifest.dataRoot, 'data', 'presets.json');
  await waitFor(
    'preset saved via compositor wtype Ctrl+S',
    async () => {
      const names = await presetNames(client);
      const onDisk =
        fs.existsSync(presetsJsonPath) && fs.readFileSync(presetsJsonPath, 'utf8').includes('Wayland CtrlS Saved');
      const applyEnabled = await client.execute(`
        const apply = Array.from(document.querySelectorAll('.editor__actions button')).find((b) => (b.querySelector('.btn__label')?.textContent || '').trim() === '应用');
        return Boolean(apply && !apply.disabled);
      `);
      return names.includes('Wayland CtrlS Saved') && onDisk && applyEnabled;
    },
    25000,
  );
  assertStep(
    assertions,
    true,
    'Compositor-level Wayland keyboard input (wtype virtual keyboard Ctrl+S) triggered app save handler: preset persisted to data/presets.json, visible in preset list, and dirty state cleared',
  );
  await client.screenshot('w1-after-wayland-ctrls-save', EVIDENCE_DIR);

  await client.setInputValue('#preset-name', 'Wayland Dirty Unsaved');
  await waitFor('W1 dirty badge visible before compositor close request', async () =>
    client.execute('const b = document.querySelector(".editor__head .badge--dirty"); return Boolean(b && !b.hidden);'),
  );
  swayIpc([`[con_id=${node.id}]`, 'kill']);
  await waitFor('Wayland xdg_toplevel.close opened close-confirm dialog', async () => isDialogOpen(client, '#confirm-dialog'), 25000);
  const closeTitle = await client.execute('return (document.querySelector("#confirm-title")?.textContent || "").trim();');
  assertStep(
    assertions,
    closeTitle === '放弃未保存的修改？',
    `Wayland compositor close request triggered app onCloseRequested guard dialog: "${closeTitle}"`,
  );
  await client.clickButton('#confirm-dialog', '取消');
  await waitFor('close-confirm dialog closed after Cancel on Wayland', async () => !(await isDialogOpen(client, '#confirm-dialog')), 15000);
  const valueAfterCancel = await client.execute('return document.querySelector("#preset-name")?.value || "";');
  const stillMapped = collectTreeNodes(swayTree()).some((n) => n.id === node.id);
  assertStep(
    assertions,
    valueAfterCancel === 'Wayland Dirty Unsaved' && switcherAppPids().length > 0 && stillMapped,
    'Cancel on Wayland close request kept window mapped, process alive, and unsaved draft preserved',
  );

  await client.setInputValue('#preset-name', 'Wayland CtrlS Saved');
  await waitFor('W1 dirty badge hidden after draft restored to baseline', async () =>
    client.execute('const b = document.querySelector(".editor__head .badge--dirty"); return Boolean(b && b.hidden);'),
  );
  await waitFor('W1 status bar ready before clean close', async () =>
    client.execute('return (document.querySelector(".status-bar__main")?.textContent || "").trim().startsWith("就绪");'),
  );
  swayIpc([`[con_id=${node.id}]`, 'kill']);
  await waitFor('app exits cleanly after clean Wayland close request', () => switcherAppPids().length === 0, 20000);
  assertStep(
    assertions,
    switcherAppPids().length === 0,
    'Clean Wayland compositor close request invoked destroyWindow() and app exited cleanly',
  );
}

async function runScenario(id, scenarioFn) {
  const startedAt = Date.now();
  const entry = {
    status: 'pass',
    assertions: [],
    warnings: [],
    error: null,
    durationMs: 0,
  };
  report.scenarios[id] = entry;
  saveReport();
  console.log(`\n=== Running ${id} ===`);

  let client = null;
  try {
    await resetFixtures();
    await startDriver(id);
    client = await WDSession.create(APP_BIN, id);
    activeSession = client;
    if (process.env.E2E_MODE === 'wayland') {
      await placeWaylandWindowForScreenshots();
    }
    await scenarioFn(client, entry.assertions);
    entry.status = 'pass';
    console.log(`=== ${id} PASSED (${Date.now() - startedAt} ms) ===`);
  } catch (error) {
    entry.status = 'fail';
    entry.error = error && error.stack ? String(error.stack) : String(error);
    console.error(`=== ${id} FAILED ===\n${entry.error}`);
    if (client) {
      try {
        await client.screenshot(`${id.toLowerCase()}-failure`, EVIDENCE_DIR);
      } catch (shotError) {
        entry.warnings.push(`Failure screenshot failed: ${shotError.message}`);
      }
    }
  } finally {
    if (client) {
      if (switcherAppPids().length > 0) {
        try {
          await client.deleteSessionSafe();
        } catch (error) {
          client.warnings.push(`Session delete cleanup error: ${error.message}`);
        }
      }
      entry.warnings.push(...client.warnings);
      if (client.jsClickFallbacks > 0) {
        entry.warnings.push(`JS click fallback used ${client.jsClickFallbacks} time(s) (see warning entries)`);
      }
      activeSession = null;
    }
    killSwitcherProcesses();
    await stopDriver();
    await waitFor(`${id} switcher app processes cleaned up`, () => switcherAppPids().length === 0, 10000).catch((error) => {
      entry.warnings.push(`Post-scenario process cleanup wait warning: ${error.message}`);
    });
    entry.durationMs = Date.now() - startedAt;
    saveReport();
  }
}

async function cleanupAll() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    killFakeChildSync();
    if (activeSession) {
      try {
        await activeSession.deleteSessionSafe();
      } catch {
        // Ignore cleanup errors.
      }
      activeSession = null;
    }
    killSwitcherProcesses();
    await stopDriver();
  })();
  return cleanupPromise;
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    cleanupAll()
      .catch(() => {})
      .finally(() => process.exit(1));
  });
}

async function main() {
  console.log(`Linux E2E starting: commit=${report.commitSha}, QA_DIR=${QA_DIR}, mode=${process.env.E2E_MODE || 'x11'}`);
  const scenarioIds =
    process.env.E2E_MODE === 'wayland' ? ['W1', 'S1', 'S2', 'S3', 'S4'] : ['S1', 'S2', 'S3', 'S4'];
  const scenarioMap = {
    W1: scenarioW1,
    S1: scenarioS1,
    S2: scenarioS2,
    S3: scenarioS3,
    S4: scenarioS4,
  };
  try {
    for (const id of scenarioIds) {
      await runScenario(id, scenarioMap[id]);
    }
  } catch (error) {
    report.error = error && error.stack ? String(error.stack) : String(error);
    console.error('Fatal harness error:', report.error);
  } finally {
    report.finishedAt = new Date().toISOString();
    saveReport();
    await cleanupAll();
  }

  const allPassed =
    Object.keys(report.scenarios).length === scenarioIds.length &&
    scenarioIds.every((key) => report.scenarios[key]?.status === 'pass') &&
    report.error === null;
  console.log(`E2E summary: ${JSON.stringify(Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, v.status])))}`);
  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  report.error = error && error.stack ? String(error.stack) : String(error);
  report.finishedAt = new Date().toISOString();
  try {
    saveReport();
  } catch {
    // Ignore report write failure on fatal exit.
  }
  console.error('Unhandled harness failure:', report.error);
  process.exitCode = 1;
});
