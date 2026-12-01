import fs from "node:fs";

/** Parse a JSON-lines file, skipping blank and malformed lines (e.g. a partially written last line). */
export function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}
