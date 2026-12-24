import * as os from "node:os";
import * as path from "node:path";

/** Expand a leading `~` or `~/` to the home directory; other paths are returned unchanged. */
export function expandHome(value: string): string {
	return value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

/** Display form of a path: the home directory prefix becomes `~`. */
export function tildePath(value: string): string {
	const home = os.homedir();
	return value === home ? "~" : value.startsWith(home + "/") ? "~" + value.slice(home.length) : value;
}
