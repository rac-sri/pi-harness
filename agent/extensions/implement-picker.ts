/**
 * Bare `/implement` (or `/implement <mission>`) opens a picker of this repo's
 * goals: runnable ones first, then the next unplanned ones, up to MAX_OPTIONS.
 * A runnable goal becomes `/implement <goal file>`, so the prompt template runs
 * unchanged; an unplanned one becomes `/plan <mission> <goal>`.
 * `/implement <request>` passes through untouched.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadPlanDirectory } from "./subagent/plans.ts";
import { createPicker, type PickResult } from "./question.ts";

export interface Goal { mission: string; number: string; name: string; status: string; file?: string }
export interface Mission { slug: string; repo?: string; date?: string; goals: Goal[] }

const RUNNABLE = ["executing", "planned"];
const UNPLANNED = ["planning", "pending"];
export const MAX_OPTIONS = 4;

function subdirectories(dir: string): string[] {
	try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(dir, entry.name)); }
	catch { return []; }
}

/** Columns of a goal table, found by header name; the default is `| NN | goal | status | file |`. */
type Columns = { name: number; status: number; file?: number };
const DEFAULT_COLUMNS: Columns = { name: 1, status: 2, file: 3 };
function headerColumns(cells: string[]): Columns | undefined {
	const find = (re: RegExp) => { const i = cells.findIndex(cell => re.test(cell)); return i >= 0 ? i : undefined; };
	const status = find(/^status$/i), name = find(/^(goal|name|title)$/i);
	if (status === undefined || name === undefined) return undefined;
	return { name, status, file: find(/^(file|goal file|path)$/i) };
}

/** Status keyword: "code-complete — T1–T5 written" -> "code-complete". */
const statusWord = (cell: string) => /^[a-z][a-z-]*/i.exec(cell.trim())?.[0].toLowerCase() ?? "";

/**
 * Parse a mission index: frontmatter plus its goals table. Columns are located by the header
 * row (missions add columns such as "Parity"); without a file column, the goal file is the
 * `NN-*.md` in the mission folder, if one exists.
 */
export function readMission(dir: string): Mission | undefined {
	let text: string;
	try { text = fs.readFileSync(path.join(dir, "mission.md"), "utf8"); } catch { return undefined; }
	const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
	const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(front)?.[1].trim();
	const slug = field("mission") ?? path.basename(dir);
	let entries: string[] = [];
	try { entries = fs.readdirSync(dir); } catch {}
	const fileFor = (number: string) => entries.find(entry => entry.startsWith(`${number}-`) && entry.endsWith(".md"));
	const goals: Goal[] = [];
	let columns = DEFAULT_COLUMNS;
	for (const line of text.split("\n")) {
		const cells = line.split("|").slice(1, -1).map(cell => cell.trim());
		if (cells.length < 3) continue;
		if (!/^\d+$/.test(cells[0])) { columns = headerColumns(cells) ?? columns; continue; }
		const listed = columns.file !== undefined ? cells[columns.file] : undefined;
		const file = listed && listed !== "-" ? listed : fileFor(cells[0]);
		goals.push({ mission: slug, number: cells[0], name: cells[columns.name] ?? "", status: statusWord(cells[columns.status] ?? ""), file: file ? path.join(dir, file) : undefined });
	}
	return { slug, repo: field("repo"), date: field("updated") ?? field("date") ?? field("created"), goals };
}

const inside = (child: string, parent: string) => { const rel = path.relative(parent, child); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };

/** Missions under the plan root whose repo contains cwd (or sits inside it). `{project}` matches any project folder. */
export function findMissions(planRoot: string, cwd: string): Mission[] {
	const [before, after = ""] = planRoot.split("{project}");
	const roots = planRoot.includes("{project}") ? subdirectories(before).map(project => path.join(project, after)) : [planRoot];
	return roots.flatMap(subdirectories).map(readMission)
		.filter((mission): mission is Mission => !!mission?.repo && (inside(cwd, mission.repo) || inside(mission.repo, cwd)));
}

const runnable = (goal: Goal) => !!goal.file && RUNNABLE.includes(goal.status);

/**
 * Picker order: each mission's next goal first, so no mission is crowded out by another's
 * long backlog; then the remaining goals. Within each group: executing, then planned, then
 * unplanned; newest mission first (updated, date or created); then goal order.
 */
export function pickerGoals(missions: Mission[]): Goal[] {
	const byDate = [...missions].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
	const rank = (goal: Goal) => runnable(goal) ? RUNNABLE.indexOf(goal.status) : RUNNABLE.length;
	const order = (goals: Goal[]) => goals.sort((a, b) => rank(a) - rank(b));
	const open = byDate.map(mission => order(mission.goals.filter(goal => runnable(goal) || UNPLANNED.includes(goal.status))));
	const firsts = order(open.flatMap(goals => goals.slice(0, 1)));
	const rest = order(open.flatMap(goals => goals.slice(1)));
	return [...firsts, ...rest].slice(0, MAX_OPTIONS);
}

export default function (pi: ExtensionAPI) {
	pi.on("input", async (event, ctx) => {
		const match = /^\/implement(?:\s+([a-z0-9][a-z0-9-]*))?\s*$/.exec(event.text.trim());
		if (event.source === "extension" || !match || !ctx.hasUI || ctx.mode !== "tui") return { action: "continue" };
		let missions: Mission[];
		try { missions = findMissions(loadPlanDirectory(ctx.cwd), ctx.cwd); }
		catch (error) { ctx.ui.notify(String(error), "error"); return { action: "handled" }; }
		if (match[1]) {
			missions = missions.filter(mission => mission.slug === match[1]);
			// A one-word request that isn't a mission goes to the template as a normal request.
			if (!missions.length) return { action: "continue" };
		}
		const goals = pickerGoals(missions);
		if (!goals.length) {
			ctx.ui.notify(missions.length ? "Every goal in these missions is done. Use /plan to add one, or /implement <request>." : "No missions for this repo. Use /plan, or /implement <request>.", "warning");
			return { action: "handled" };
		}
		const context = missions.map(mission => `# ${mission.slug}\n${mission.goals.map(goal => `${goal.number} ${goal.name} · ${goal.status}`).join("\n")}`).join("\n");
		const options = goals.map((goal, i) => ({ label: `${goal.number} ${goal.name}${i === 0 ? " (next)" : ""}`, description: `${goal.mission} · ${goal.status}${runnable(goal) ? "" : " · not planned yet: runs /plan for it first"}` }));
		const result = await ctx.ui.custom<PickResult>((tui, theme, _keys, done) => createPicker("Which goal do you want to implement?", options, false, theme, done, () => tui.requestRender(), context, () => tui.terminal.rows));
		if (!result) return { action: "handled" };
		if (result.other) {
			const request = (await ctx.ui.input("What should be implemented?", "Describe the change"))?.trim();
			return request ? { action: "transform", text: `/implement ${request}` } : { action: "handled" };
		}
		const goal = goals[result.indices[0]];
		return { action: "transform", text: runnable(goal) ? `/implement ${goal.file}` : `/plan ${goal.mission} goal ${goal.number}: ${goal.name}` };
	});
}
