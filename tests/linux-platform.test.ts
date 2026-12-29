import { describe, expect, test } from "bun:test";

import {
  chatDbPathPlaceholder,
  chatDiscoverySupport,
  chatDriveScanNotice,
  detectDesktopOs,
} from "../src/platform";

describe("detectDesktopOs", () => {
  test("classifies Windows platforms and user agents", () => {
    expect(detectDesktopOs({ platform: "Win32" })).toBe("windows");
    expect(
      detectDesktopOs({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      }),
    ).toBe("windows");
  });

  test("classifies Linux platforms and WebKitGTK user agents", () => {
    expect(detectDesktopOs({ platform: "Linux x86_64" })).toBe("linux");
    expect(
      detectDesktopOs({
        platform: "Linux x86_64",
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      }),
    ).toBe("linux");
    expect(
      detectDesktopOs({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15",
      }),
    ).toBe("linux");
  });

  test("falls back to other for unknown and Android environments", () => {
    expect(detectDesktopOs({})).toBe("other");
    expect(
      detectDesktopOs({
        platform: "MacIntel",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15",
      }),
    ).toBe("other");
    expect(detectDesktopOs({ platform: "Darwin" })).toBe("other");
    expect(
      detectDesktopOs({
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36",
      }),
    ).toBe("other");
  });
});

describe("OS-specific chat database wording", () => {
  test("uses the Windows database path example only on Windows", () => {
    expect(chatDbPathPlaceholder("windows")).toContain(
      "C:\\Users\\<用户>\\.local\\share\\opencode\\opencode.db",
    );
    expect(chatDbPathPlaceholder("linux")).toContain(
      "~/.local/share/opencode/opencode.db",
    );
    expect(chatDbPathPlaceholder("linux")).not.toContain("C:\\");
    expect(chatDbPathPlaceholder("other")).toContain(
      "~/.local/share/opencode/opencode.db",
    );
    expect(chatDbPathPlaceholder("other")).not.toContain("C:\\");
  });

  test("uses non-drive scan wording outside Windows", () => {
    expect(chatDiscoverySupport("linux")).not.toBe(
      chatDiscoverySupport("windows"),
    );
    expect(chatDiscoverySupport("linux")).not.toContain("驱动器");
    expect(chatDriveScanNotice("linux")).not.toBe(
      chatDriveScanNotice("windows"),
    );
    expect(chatDriveScanNotice("linux")).not.toContain("驱动器");
    expect(chatDiscoverySupport("other")).toBe(chatDiscoverySupport("linux"));
    expect(chatDriveScanNotice("other")).toBe(chatDriveScanNotice("linux"));
  });
});
