/** Main session: syntax-check files that a bash command changed (see lib/bash-syntax.ts). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBashSyntax } from "./lib/bash-syntax.ts";

export default function (pi: ExtensionAPI) {
	registerBashSyntax(pi);
}
