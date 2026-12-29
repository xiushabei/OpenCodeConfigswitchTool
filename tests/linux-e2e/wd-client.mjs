import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const WD_BASE = process.env.WD_BASE || 'http://127.0.0.1:4444';
const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(description, fn, timeoutMs = 20000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (true) {
    try {
      const result = await fn();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const suffix = lastError ? ` (last error: ${lastError.message || lastError})` : '';
      throw new Error(`Timeout waiting for: ${description}${suffix}`);
    }
    await sleep(intervalMs);
  }
}

export function extractElementId(ref) {
  if (!ref) return null;
  if (typeof ref === 'string') return ref;
  if (typeof ref === 'object') {
    return ref[W3C_ELEMENT_KEY] ?? ref.ELEMENT ?? null;
  }
  return null;
}

export function elArg(id) {
  return { [W3C_ELEMENT_KEY]: id };
}

export async function wdRequest(method, wdPath, body, timeoutMs = 30000) {
  const response = await fetch(`${WD_BASE}${wdPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { value: { message: text } };
  }
  const value = parsed.value;
  const webdriverError =
    value && typeof value === 'object' && typeof value.error === 'string' ? value.error : null;
  if (!response.ok || webdriverError !== null) {
    const detail = value && typeof value === 'object' ? value.message : text;
    const error = new Error(
      `WebDriver ${method} ${wdPath} HTTP ${response.status} error=${webdriverError || 'none'} message=${detail || ''}`,
    );
    error.code = webdriverError || `http-${response.status}`;
    throw error;
  }
  return parsed;
}

export class WDSession {
  constructor(sessionId, label = 'session') {
    this.id = sessionId;
    this.label = label;
    this.warnings = [];
    this.jsClickFallbacks = 0;
  }

  static async create(applicationBin, label = 'session') {
    // On Linux tauri-driver rewrites `tauri:options` into `webkitgtk:browserOptions` and leaves
    // `browserName` untouched; WebKitWebDriver matches `webkitgtk:browserOptions` and rejects a
    // mismatched browserName like "wry" with "session not created: Failed to match capabilities".
    // Omit browserName (same as official tauri-apps wdio configs on Linux).
    const payload = {
      capabilities: {
        alwaysMatch: {
          'tauri:options': { application: applicationBin, args: [] },
        },
      },
    };
    const data = await wdRequest('POST', '/session', payload);
    const sessionId = data.value?.sessionId ?? data.sessionId ?? null;
    if (!sessionId) {
      throw new Error(`No sessionId in new session response: ${JSON.stringify(data)}`);
    }
    return new WDSession(sessionId, label);
  }

  wd(method, subPath, body) {
    return wdRequest(method, `/session/${this.id}${subPath}`, body);
  }

  async execute(script, ...args) {
    const data = await this.wd('POST', '/execute/sync', { script, args });
    return data.value;
  }

  async findAll(css) {
    const data = await this.wd('POST', '/elements', { using: 'css selector', value: css });
    return (Array.isArray(data.value) ? data.value : [])
      .map((ref) => extractElementId(ref))
      .filter(Boolean);
  }

  async find(css) {
    const ids = await this.findAll(css);
    return ids[0] ?? null;
  }

  async clickEl(elId) {
    try {
      await this.wd('POST', `/element/${elId}/click`, {});
      return 'webdriver';
    } catch (error) {
      this.jsClickFallbacks += 1;
      const note = `WebDriver click failed for element ${elId}, used JS el.click() fallback: ${error.message}`;
      this.warnings.push(note);
      const clicked = await this.execute(
        'if (!arguments[0] || !arguments[0].isConnected) return false; arguments[0].click(); return true;',
        elArg(elId),
      );
      if (!clicked) {
        throw new Error(`Element ${elId} detached before JS click fallback (original error: ${error.message})`);
      }
      return 'js';
    }
  }

  async clickButton(containerCss, label, timeoutMs = 20000) {
    return waitFor(
      `button "${label}" enabled in ${containerCss}`,
      async () => {
        const ref = await this.execute(
          `
          const root = document.querySelector(arguments[0]);
          if (!root) return null;
          const label = arguments[1];
          for (const b of root.querySelectorAll('button')) {
            if (b.disabled) continue;
            const labelEl = b.querySelector('.btn__label');
            const text = (labelEl ? labelEl.textContent : b.textContent || '').trim();
            const aria = (b.getAttribute('aria-label') || '').trim();
            if (text === label || aria === label) return b;
          }
          return null;
          `,
          containerCss,
          label,
        );
        const elId = extractElementId(ref);
        if (!elId) return false;
        await this.clickEl(elId);
        return label;
      },
      timeoutMs,
    );
  }

  async clickSelector(css, timeoutMs = 20000) {
    return waitFor(
      `clickable selector ${css}`,
      async () => {
        const elId = await this.find(css);
        if (!elId) return false;
        const enabled = await this.execute(
          'const el = arguments[0]; return !el.disabled && !el.hidden;',
          elArg(elId),
        );
        if (!enabled) return false;
        await this.clickEl(elId);
        return true;
      },
      timeoutMs,
    );
  }

  async setInputValue(css, value) {
    const actual = await this.execute(
      `
      const el = document.querySelector(arguments[0]);
      if (!el) throw new Error('Input not found: ' + arguments[0]);
      el.focus();
      el.value = arguments[1];
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
      `,
      css,
      value,
    );
    if (actual !== value) {
      throw new Error(`Input value mismatch for ${css}: expected ${JSON.stringify(value)}, got ${JSON.stringify(actual)}`);
    }
    return actual;
  }

  async dismissNativeAlertIfPresent() {
    try {
      const textData = await this.wd('GET', '/alert/text');
      await this.wd('POST', '/alert/dismiss', {});
      return { dismissed: true, text: textData.value ?? '' };
    } catch (error) {
      if (error.code === 'no such alert') return { dismissed: false };
      return { dismissed: false, error: error.message };
    }
  }

  async screenshot(name, evidenceDir) {
    try {
      await waitFor(
        `finite CSS animations settled before screenshot ${name}`,
        async () =>
          this.execute(`
            if (typeof document.getAnimations !== 'function') return true;
            let anims;
            try { anims = document.getAnimations({ subtree: true }); } catch (e) { anims = document.getAnimations(); }
            return anims.every((a) => {
              if (!a.effect || typeof a.effect.getComputedTiming !== 'function') return true;
              const t = a.effect.getComputedTiming();
              return t.iterations === Infinity || (a.playState !== 'running' && a.playState !== 'pending');
            });
          `),
        8000,
        100,
      );
    } catch (error) {
      this.warnings.push(`Animation settle wait warning for ${name}: ${error.message}`);
    }
    const waylandMode = process.env.E2E_SCREENSHOT_MODE === 'wayland';
    const dir = waylandMode
      ? path.join(evidenceDir, 'screenshots', 'wayland')
      : path.join(evidenceDir, 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    if (waylandMode) {
      const wdFile = path.join(dir, `${name}-webdriver.png`);
      const waylandFile = path.join(dir, `${name}-wayland.png`);
      try {
        const data = await this.wd('GET', '/screenshot');
        if (typeof data.value !== 'string' || data.value.length === 0) {
          throw new Error('Empty base64 screenshot payload');
        }
        fs.writeFileSync(wdFile, Buffer.from(data.value, 'base64'));
      } catch (error) {
        this.warnings.push(`WebDriver screenshot ${name} failed: ${error.message}`);
      }
      try {
        const grimBin = process.env.GRIM_BIN || 'grim';
        execFileSync(grimBin, [waylandFile], {
          env: process.env,
          stdio: 'pipe',
          timeout: 20000,
        });
      } catch (error) {
        this.warnings.push(`grim Wayland screenshot ${name} failed: ${error.message}`);
      }
      return { wdFile, waylandFile };
    }
    const x11Dir = path.join(evidenceDir, 'screenshots');
    fs.mkdirSync(x11Dir, { recursive: true });
    const wdFile = path.join(x11Dir, `${name}.png`);
    const x11File = path.join(x11Dir, `${name}-x11.png`);
    try {
      const data = await this.wd('GET', '/screenshot');
      if (typeof data.value !== 'string' || data.value.length === 0) {
        throw new Error('Empty base64 screenshot payload');
      }
      fs.writeFileSync(wdFile, Buffer.from(data.value, 'base64'));
    } catch (error) {
      this.warnings.push(`WebDriver screenshot ${name} failed: ${error.message}`);
    }
    try {
      execFileSync('scrot', [x11File], {
        env: process.env,
        stdio: 'pipe',
        timeout: 15000,
      });
    } catch (error) {
      this.warnings.push(`scrot X11 screenshot ${name} failed: ${error.message}`);
    }
    return { wdFile, x11File };
  }

  async deleteSessionSafe() {
    await this.dismissNativeAlertIfPresent();
    try {
      await this.wd('DELETE', '');
      return true;
    } catch (error) {
      this.warnings.push(`DELETE session ${this.id} warning: ${error.message}`);
      return false;
    }
  }
}
