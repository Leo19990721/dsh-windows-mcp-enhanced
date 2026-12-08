import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SESSION_GRANTS_FILE = "dsh-windows-mcp.session-grants.json";
const VERSION = 1;
const MAX_GRANT_ENTRIES = 256;

function readGrants(file) {
  try {
    const text = readFileSync(file, "utf8");
    // Prefix JSON property names before parsing so even integer-like IDs retain
    // their order in the file. Property names are JSON strings followed by `:`.
    const data = JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/gu, (token, colon) =>
      colon === undefined ? token : `"_${token.slice(1)}`,
    ));
    const grants = data?._grants;
    if (data?._version !== VERSION || !grants || typeof grants !== "object" || Array.isArray(grants)) return new Map();
    return new Map(Object.entries(grants)
      .map(([key, enabled]) => [key.slice(1), enabled])
      .filter(([id, enabled]) => id.length > 0 && id.length <= 128 && typeof enabled === "boolean")
      .slice(-MAX_GRANT_ENTRIES));
  } catch {
    // A missing, unreadable or corrupt file leaves the settings default in use.
    return new Map();
  }
}

function writeGrants(file, grants) {
  // Serializing a plain object would move integer-like session IDs to the front.
  const entries = Array.from(grants, ([id, enabled]) => `    ${JSON.stringify(id)}: ${enabled}`);
  const payload = `{\n  "version": ${VERSION},\n  "grants": {\n${entries.join(",\n")}\n  }\n}\n`;
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* keep the original write error */ }
    throw error;
  }
}

/** Load this activation's explicit decisions; both true and false override defaults. */
export function openSessionGrants(home, warn) {
  const file = join(home, SESSION_GRANTS_FILE);
  const grants = readGrants(file);
  return {
    get(sessionId) {
      return grants.get(sessionId);
    },
    rememberGrant(sessionId, enabled) {
      grants.delete(sessionId);
      grants.set(sessionId, enabled);
      if (grants.size > MAX_GRANT_ENTRIES) grants.delete(grants.keys().next().value);
      try {
        writeGrants(file, grants);
      } catch (error) {
        warn(`could not persist the Computer Use grant; it only applies until reload: ${String(error)}`);
      }
    },
  };
}
