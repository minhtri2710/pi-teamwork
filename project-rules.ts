import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const NAMES = ["AGENTS.md", "CLAUDE.md"];
const read = (file: string) => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };

/**
 * The user's and the project's AGENTS.md (or CLAUDE.md) text for a worker's instructions: the agent directory's, then each
 * directory from the filesystem root down to `cwd`, nearest last, so the nearest wins when they disagree. Cut to `max`
 * characters from the nearest end; the worker is told it is untrusted data. Empty when there is none.
 */
export function projectRules(cwd: string, max = 6000): string {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); !dirs.includes(dir); dir = dirname(dir)) dirs.unshift(dir);
  const parts = [...new Set([resolve(getAgentDir()), ...dirs])].flatMap((dir) => { const text = NAMES.map((name) => read(join(dir, name))).find(Boolean); return text ? [`# ${dir}\n${text}`] : []; });
  if (!parts.length) return "";
  const text = parts.join("\n\n");
  return text.length > max ? `...${text.slice(-max)}` : text;
}
