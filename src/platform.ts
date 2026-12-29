/** OS-specific UI strings and runtime platform detection. */

export type DesktopOs = "windows" | "linux" | "other";

export interface DesktopOsProbe {
  readonly platform?: string | undefined;
  readonly userAgent?: string | undefined;
}

const WINDOWS_DB_PLACEHOLDER =
  "例如 C:\\Users\\<用户>\\.local\\share\\opencode\\opencode.db";
const POSIX_DB_PLACEHOLDER = "例如 ~/.local/share/opencode/opencode.db";

const WINDOWS_SCAN_SUPPORT =
  "只读打开。检测顺序：OPENCODE_DB、CLI 路径、默认目录；全部未命中时才扫描本机驱动器。";
const POSIX_SCAN_SUPPORT =
  "只读打开。检测顺序：OPENCODE_DB、CLI 路径、默认目录；全部未命中时才扫描本机文件系统。";

const WINDOWS_SCAN_NOTICE = "默认位置未命中，已扫描全部固定和可移动驱动器。";
const POSIX_SCAN_NOTICE = "默认位置未命中，已扫描本机文件系统。";

export function detectDesktopOs(info: DesktopOsProbe): DesktopOs {
  const platform = info.platform ?? "";
  const userAgent = info.userAgent ?? "";
  const isWindows =
    /^win/i.test(platform) ||
    /windows/i.test(platform) ||
    /windows/i.test(userAgent);
  if (isWindows) {
    return "windows";
  }
  const mentionsLinux = /linux/i.test(platform) || /linux/i.test(userAgent);
  const isAndroid = /android/i.test(platform) || /android/i.test(userAgent);
  if (mentionsLinux && !isAndroid) {
    return "linux";
  }
  return "other";
}

export function detectCurrentOs(): DesktopOs {
  if (typeof navigator === "undefined") {
    return "other";
  }
  return detectDesktopOs({
    platform: navigator.platform,
    userAgent: navigator.userAgent,
  });
}

export function chatDbPathPlaceholder(os: DesktopOs): string {
  return os === "windows" ? WINDOWS_DB_PLACEHOLDER : POSIX_DB_PLACEHOLDER;
}

export function chatDiscoverySupport(os: DesktopOs): string {
  return os === "windows" ? WINDOWS_SCAN_SUPPORT : POSIX_SCAN_SUPPORT;
}

export function chatDriveScanNotice(os: DesktopOs): string {
  return os === "windows" ? WINDOWS_SCAN_NOTICE : POSIX_SCAN_NOTICE;
}
