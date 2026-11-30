/**
 * Sandbox Extension - OS-level sandboxing for bash commands
 *
 * Uses @anthropic-ai/sandbox-runtime to enforce filesystem and network
 * restrictions on bash commands at the OS level (sandbox-exec on macOS,
 * bubblewrap on Linux).
 *
 * Note: this example intentionally overrides the built-in `bash` tool to show
 * how built-in tools can be replaced. Alternatively, you could sandbox `bash`
 * via `tool_call` input mutation without replacing the tool.
 *
 * Config files (project settings may only tighten global policy):
 * - ~/.pi/agent/extensions/sandbox.json (global)
 * - <cwd>/.pi/sandbox.json (project-local)
 *
 * Example .pi/sandbox.json:
 * ```json
 * {
 *   "enabled": true,
 *   "network": {
 *     "allowedDomains": ["github.com", "*.github.com"],
 *     "deniedDomains": []
 *   },
 *   "filesystem": {
 *     "denyRead": ["~/.ssh", "~/.aws"],
 *     "allowWrite": [".", "/tmp"],
 *     "denyWrite": [".env"]
 *   }
 * }
 * ```
 *
 * Usage:
 * - `pi -e ./sandbox` - sandbox enabled with default/config settings
 * - `pi -e ./sandbox --no-sandbox` - disable sandboxing
 * - `/sandbox` - show current sandbox configuration
 *
 * Setup:
 * 1. Copy sandbox/ directory to ~/.pi/agent/extensions/
 * 2. Run `npm install` in ~/.pi/agent/extensions/sandbox/
 *
 * Linux also requires: bubblewrap, socat, ripgrep
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type BashOperations, CONFIG_DIR_NAME, createBashTool, createLocalBashOperations, getAgentDir } from "@earendil-works/pi-coding-agent";
import { SECRET_PATHS, VAULT_ROOT } from "../creds-guard.ts";
import { registerVerification } from "../lib/verification.ts";
import { registerDebugger } from "../lib/debugger.ts";

interface SandboxConfig extends SandboxRuntimeConfig {
	enabled?: boolean;
}

const DEFAULT_CONFIG: SandboxConfig = {
	enabled: true,
	network: {
		allowedDomains: [
			"npmjs.org",
			"*.npmjs.org",
			"registry.npmjs.org",
			"registry.yarnpkg.com",
			"pypi.org",
			"*.pypi.org",
			"github.com",
			"*.github.com",
			"api.github.com",
			"raw.githubusercontent.com",
		],
		deniedDomains: [],
	},
	filesystem: {
		denyRead: [...SECRET_PATHS, VAULT_ROOT, ".env", "~/.env"],
		allowWrite: [".", "/tmp"],
		denyWrite: [".env", ".env.*", "*.pem", "*.key"],
	},
};

/**
 * Extra write paths for a linked git worktree. Its index and HEAD live in the main repository's
 * `.git/worktrees/<name>`, and commits write objects, refs and reflogs to the shared `.git`, all
 * outside the worktree. Only those folders are opened; hooks and config stay read-only.
 * A normal checkout (or no repository) needs nothing extra.
 */
export function worktreeGitPaths(cwd: string): string[] {
	let gitDir: string, commonDir: string;
	try {
		[gitDir, commonDir] = execFileSync("git", ["-C", cwd, "rev-parse", "--git-dir", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
			.trim().split("\n").map(dir => resolve(cwd, dir));
	} catch { return []; }
	if (!gitDir || !commonDir || gitDir === commonDir) return [];
	return [gitDir, join(commonDir, "objects"), join(commonDir, "refs"), join(commonDir, "logs")];
}

function loadConfig(cwd: string): SandboxConfig {
	const projectConfigPath = join(cwd, CONFIG_DIR_NAME, "sandbox.json");
	const globalConfigPath = join(getAgentDir(), "extensions", "sandbox.json");

	let globalConfig: Partial<SandboxConfig> = {};
	let projectConfig: Partial<SandboxConfig> = {};

	if (existsSync(globalConfigPath)) {
		try {
			globalConfig = JSON.parse(readFileSync(globalConfigPath, "utf-8"));
		} catch (e) {
			throw new Error(`Could not parse ${globalConfigPath}: ${e}`);
		}
	}

	if (existsSync(projectConfigPath)) {
		try {
			projectConfig = JSON.parse(readFileSync(projectConfigPath, "utf-8"));
		} catch (e) {
			throw new Error(`Could not parse ${projectConfigPath}: ${e}`);
		}
	}

	return mergeProjectConfig(deepMerge(DEFAULT_CONFIG, globalConfig), projectConfig);
}

export function mergeProjectConfig(trusted: SandboxConfig, projectConfig: Partial<SandboxConfig>): SandboxConfig {
	// Repository-controlled settings may tighten policy, never remove global guards.
	if (projectConfig.enabled === false || projectConfig.enableWeakerNestedSandbox || projectConfig.ignoreViolations) {
		throw new Error("Project sandbox configuration cannot disable or weaken global isolation");
	}
	const restrict = (base: string[], requested?: string[]) => {
		if (!requested) return base;
		if (!Array.isArray(requested) || requested.some(value => !base.includes(value))) throw new Error("Project sandbox allowlists must be subsets of the global allowlists");
		return requested;
	};
	return {
		...trusted,
		network: {
			...trusted.network,
			allowedDomains: restrict(trusted.network.allowedDomains, projectConfig.network?.allowedDomains),
			deniedDomains: [...trusted.network.deniedDomains, ...(projectConfig.network?.deniedDomains ?? [])],
		},
		filesystem: {
			...trusted.filesystem,
			allowWrite: restrict(trusted.filesystem.allowWrite, projectConfig.filesystem?.allowWrite),
			denyRead: [...trusted.filesystem.denyRead, ...(projectConfig.filesystem?.denyRead ?? [])],
			denyWrite: [...trusted.filesystem.denyWrite, ...(projectConfig.filesystem?.denyWrite ?? [])],
		},
	};
}

function deepMerge(base: SandboxConfig, overrides: Partial<SandboxConfig>): SandboxConfig {
	const result: SandboxConfig = { ...base };

	if (overrides.enabled !== undefined) result.enabled = overrides.enabled;
	if (overrides.network) {
		result.network = { ...base.network, ...overrides.network };
	}
	if (overrides.filesystem) {
		result.filesystem = { ...base.filesystem, ...overrides.filesystem };
	}

	const extOverrides = overrides as {
		ignoreViolations?: Record<string, string[]>;
		enableWeakerNestedSandbox?: boolean;
	};
	const extResult = result as { ignoreViolations?: Record<string, string[]>; enableWeakerNestedSandbox?: boolean };

	if (extOverrides.ignoreViolations) {
		extResult.ignoreViolations = extOverrides.ignoreViolations;
	}
	if (extOverrides.enableWeakerNestedSandbox !== undefined) {
		extResult.enableWeakerNestedSandbox = extOverrides.enableWeakerNestedSandbox;
	}

	return result;
}

function createSandboxedBashOps(): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout }) {
			if (signal?.aborted) throw new Error("aborted");
			if (!existsSync(cwd)) {
				throw new Error(`Working directory does not exist: ${cwd}`);
			}

			const wrappedCommand = await SandboxManager.wrapWithSandbox(command);

			return new Promise((resolve, reject) => {
				const child = spawn("bash", ["-c", wrappedCommand], {
					cwd,
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
				});

				let timedOut = false;
				let timeoutHandle: NodeJS.Timeout | undefined;

				if (timeout !== undefined && timeout > 0) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						if (child.pid) {
							try {
								process.kill(-child.pid, "SIGKILL");
							} catch {
								child.kill("SIGKILL");
							}
						}
					}, timeout * 1000);
				}

				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);

				child.on("error", (err) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					reject(err);
				});

				const onAbort = () => {
					if (child.pid) {
						try {
							process.kill(-child.pid, "SIGKILL");
						} catch {
							child.kill("SIGKILL");
						}
					}
				};

				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) onAbort();

				child.on("close", (code) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					signal?.removeEventListener("abort", onAbort);

					if (signal?.aborted) {
						reject(new Error("aborted"));
					} else if (timedOut) {
						reject(new Error(`timeout:${timeout}`));
					} else {
						resolve({ exitCode: code });
					}
				});
			});
		},
	};
}

const DENIAL = /Operation not permitted|PermissionDenied|\bEPERM\b/;

/** A note for bash output that looks like a Seatbelt denial, or undefined. */
export function sandboxDenialNote(content: readonly { type: string; text?: string }[]): string | undefined {
	const text = content.map(part => part.type === "text" ? part.text ?? "" : "").join("\n");
	if (!DENIAL.test(text)) return undefined;
	return "\n\n[harness] \"Operation not permitted\" / PermissionDenied here almost always means the OS sandbox denied the operation: a path outside allowWrite or in denyRead, a socket bind, or network beyond the domain allowlist. Rerunning, filtering or narrowing the command will not change it. Do not retry; tell the user which operation was denied.";
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("no-sandbox", {
		description: "Disable OS-level sandboxing for bash commands",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("debug-unsandboxed", {
		description: "Allow LLDB debugger calls outside the OS sandbox (bash remains sandboxed); inherited by executor children",
		type: "boolean",
		default: false,
	});
	let debugUnsandboxed = false;
	const localCwd = process.cwd();
	const localBash = createBashTool(localCwd);

	let sandboxEnabled = false;
	let sandboxInitialized = false;
	let explicitlyDisabled = false;
	const toolOperations = () => {
		if (explicitlyDisabled) return createLocalBashOperations();
		if (!sandboxEnabled || !sandboxInitialized) throw new Error("Sandbox unavailable: verification blocked");
		return createSandboxedBashOps();
	};
	registerVerification(pi, toolOperations);
	registerDebugger(pi, () => {
		if (debugUnsandboxed || explicitlyDisabled) return createLocalBashOperations();
		if (process.platform === "darwin") throw new Error("macOS Seatbelt blocks LLDB process control. Restart Pi with --debug-unsandboxed to explicitly allow debugger calls outside the OS sandbox; bash remains sandboxed.");
		return toolOperations();
	});

	pi.registerTool({
		...localBash,
		label: "bash (sandboxed)",
		async execute(id, params, signal, onUpdate, _ctx) {
			if (!sandboxEnabled || !sandboxInitialized) {
				if (explicitlyDisabled) return localBash.execute(id, params, signal, onUpdate);
				throw new Error("Sandbox unavailable: bash blocked. Fix initialization or explicitly launch with --no-sandbox.");
			}

			const sandboxedBash = createBashTool(localCwd, {
				operations: createSandboxedBashOps(),
			});
			return sandboxedBash.execute(id, params, signal, onUpdate);
		},
	});

	// Small models rerun a sandbox denial with small variations for dozens of calls; name it on the first one.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash" || !sandboxEnabled || !sandboxInitialized) return;
		const note = sandboxDenialNote(event.content);
		if (note) return { content: [...event.content, { type: "text", text: note }] };
	});

	pi.on("user_bash", () => {
		if (explicitlyDisabled) return;
		if (!sandboxEnabled || !sandboxInitialized) return { operations: { exec: async () => { throw new Error("Sandbox unavailable: bash blocked"); } } };
		return { operations: createSandboxedBashOps() };
	});

	pi.on("session_start", async (_event, ctx) => {
		sandboxEnabled = false;
		explicitlyDisabled = false;
		debugUnsandboxed = pi.getFlag("debug-unsandboxed") === true || process.env.PI_SUBAGENT_CHILD === "1" && process.env.PI_DEBUG_UNSANDBOXED === "1";
		if (process.env.PI_SUBAGENT_CHILD !== "1") {
			if (debugUnsandboxed) process.env.PI_DEBUG_UNSANDBOXED = "1";
			else delete process.env.PI_DEBUG_UNSANDBOXED;
		}
		if (debugUnsandboxed) ctx.ui.notify("LLDB debugger calls run outside the OS sandbox; bash keeps its configured sandbox.", "warning");
		const noSandbox = pi.getFlag("no-sandbox") as boolean;

		if (noSandbox) {
			explicitlyDisabled = true;
			sandboxEnabled = false;
			ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
			return;
		}

		let config: SandboxConfig;
		try { config = loadConfig(ctx.cwd); }
		catch (err) {
			ctx.ui.notify(`Sandbox configuration rejected: ${err instanceof Error ? err.message : err}`, "error");
			return;
		}

		if (!config.enabled) {
			explicitlyDisabled = true;
			sandboxEnabled = false;
			ctx.ui.notify("Sandbox disabled via config", "info");
			return;
		}

		const platform = process.platform;
		if (platform !== "darwin" && platform !== "linux") {
			sandboxEnabled = false;
			ctx.ui.notify(`Sandbox not supported on ${platform}`, "warning");
			return;
		}

		try {
			const configExt = config as unknown as {
				ignoreViolations?: Record<string, string[]>;
				enableWeakerNestedSandbox?: boolean;
			};

			const worktreePaths = worktreeGitPaths(ctx.cwd);
			if (worktreePaths.length) config.filesystem = { ...config.filesystem, allowWrite: [...config.filesystem.allowWrite, ...worktreePaths] };
			await SandboxManager.initialize({
				network: config.network,
				filesystem: config.filesystem,
				ignoreViolations: configExt.ignoreViolations,
				enableWeakerNestedSandbox: configExt.enableWeakerNestedSandbox,
			});

			sandboxEnabled = true;
			sandboxInitialized = true;

			const networkCount = config.network?.allowedDomains?.length ?? 0;
			const writeCount = config.filesystem?.allowWrite?.length ?? 0;
			ctx.ui.setStatus(
				"sandbox",
				ctx.ui.theme.fg("accent", `🔒 Sandbox: ${networkCount} domains, ${writeCount} write paths`),
			);
			ctx.ui.notify("Sandbox initialized", "info");
		} catch (err) {
			sandboxEnabled = false;
			ctx.ui.notify(`Sandbox initialization failed: ${err instanceof Error ? err.message : err}`, "error");
		}
	});

	pi.on("session_shutdown", async () => {
		if (sandboxInitialized) {
			try {
				await SandboxManager.reset();
			} catch {
				// Ignore cleanup errors
			}
		}
	});

	pi.registerCommand("sandbox", {
		description: "Show sandbox configuration",
		handler: async (_args, ctx) => {
			if (!sandboxEnabled) {
				ctx.ui.notify("Sandbox is disabled", "info");
				return;
			}

			const config = loadConfig(ctx.cwd);
			const lines = [
				"Sandbox Configuration:",
				"",
				"Network:",
				`  Allowed: ${config.network?.allowedDomains?.join(", ") || "(none)"}`,
				`  Denied: ${config.network?.deniedDomains?.join(", ") || "(none)"}`,
				"",
				"Filesystem:",
				`  Deny Read: ${config.filesystem?.denyRead?.join(", ") || "(none)"}`,
				`  Allow Write: ${config.filesystem?.allowWrite?.join(", ") || "(none)"}`,
				`  Deny Write: ${config.filesystem?.denyWrite?.join(", ") || "(none)"}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
