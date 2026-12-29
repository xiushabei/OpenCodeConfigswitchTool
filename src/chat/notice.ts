import { chatDriveScanNotice, detectCurrentOs } from "../platform";
import type { ChatDiscovery } from "./types";

/** Join discovery and per-command warnings into one visible note. */
export function chatNotice(
  discovery: ChatDiscovery | null,
  warnings: readonly string[],
): string | null {
  const lines: string[] = [];
  if (discovery !== null) {
    if (discovery.searchedAllDrives) {
      lines.push(chatDriveScanNotice(detectCurrentOs()));
    }
    lines.push(...discovery.warnings);
  }
  lines.push(...warnings);
  const clean = lines.filter((line) => line.trim().length > 0);
  return clean.length > 0 ? clean.join("\n") : null;
}
