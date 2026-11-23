// Plays the whole game the way an operator would, on the game's own rules, and checks that it can be won, that every log
// can be recovered, and that the logs tell one story.
// Usage: npm run playthrough -- [--speed N | --fast] [--seed N] [--contracts N] [--quiet]
//   default is real time (1×), echoing the terminal as it plays; --speed 10 runs ten times faster; --fast as fast as
//   the machine allows, printing one line per site.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Best, type Campaign, CREW_TOTAL, FINAL_LOG, FINAL_SITE, Game, type LogKind, REGIONS, regionOf, type SaveStore, seeded, type Sink, type Sound, STORY_TOTAL } from "../../src/features/game/shared/index.ts";
import { type Next, Operator, typingTime } from "./operator.ts";
import { crewLogs, storyLogs, storyProblems } from "./story-check.ts";

const PROJECT = join(import.meta.dirname, "..", "..");
const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
	const i = args.indexOf(`--${name}`);
	return i < 0 ? undefined : args[i + 1];
};
const fast = args.includes("--fast");
const speed = fast ? Infinity : Number(option("speed") ?? 1);
const seed = Number(option("seed") ?? Math.floor(Math.random() * 1e6));
const contracts = Number(option("contracts") ?? 8);
const quiet = args.includes("--quiet") || (fast && !args.includes("--verbose"));
const DEEP_PER_CONTRACT = 10;
const STEP = 1 / 60;
const LOOK_AGAIN = 0.25;

class Screen implements Sink {
	listeners: ((text: string, kind: LogKind) => void)[] = [];
	log(text: string, kind: LogKind): void {
		for (const listen of this.listeners) listen(text, kind);
	}
	sound(_: Sound): void {}
	clear(): void {}
	toggleSound(): boolean {
		return false;
	}
	soundOn(): boolean {
		return false;
	}
}

class Saves implements SaveStore {
	saved: Campaign | null = null;
	record: Best | null = null;
	done = false;
	logs: string[] = [];
	seen = false;
	ends: string[] = [];
	campaign = (): Campaign | null => (this.saved === null ? null : structuredClone(this.saved));
	best = (): Best | null => this.record;
	tutorialDone = (): boolean => this.done;
	keepCampaign(c: Campaign | null): void {
		this.saved = c === null ? null : structuredClone(c);
	}
	keepBest(b: Best): void {
		this.record = b;
	}
	finishTutorial(): void {
		this.done = true;
	}
	archive = (): readonly string[] => this.logs;
	keepLog(id: string): void {
		if (!this.logs.includes(id)) this.logs.push(id);
	}
	introSeen = (): boolean => this.seen;
	markIntroSeen(): void {
		this.seen = true;
	}
	endings = (): readonly string[] => this.ends;
	keepEnding(e: string): void {
		this.ends.push(e);
	}
}

interface SiteRecord {
	contract: number;
	site: number;
	name: string;
	outcome: "cleared" | "lost" | "abandoned" | "playing";
	scrap: number;
	fuel: number;
	surveyed: string;
	drones: number;
	lost: string[];
	kills: number;
	logs: string[];
	notes: string[];
	seconds: number;
	story: string | null;
	storyRead: boolean;
	storyGuarded: boolean;
}

const screen = new Screen(), saves = new Saves(), game = new Game(screen, saves, seeded(seed));
const sites: SiteRecord[] = [], storyReads: { id: string; contract: number; site: number; again: boolean }[] = [];
const endings: { contract: number; choice: string; text: string[] }[] = [];
const odd: string[] = [];
let contract = 0, orientation = false, current: SiteRecord | null = null, clock = 0, lastRead: { id: string } | null = null, endingText: string[] | null = null;

const want = (): Next => {
	if (archiveComplete() && orientation && informedEnding()) return "stop";
	const missingBore = crewLogs().some((l) => l.region === "bore" && !saves.logs.includes(l.id)) || !saves.logs.includes(FINAL_LOG);
	const camp = game.campaign;
	if (camp?.ended && missingBore && camp.jump < FINAL_SITE + DEEP_PER_CONTRACT) return "more-deep";
	if (camp?.ended && archiveComplete() && !informedEnding()) return contract >= contracts ? "stop" : "new-contract";
	return contract >= contracts ? "stop" : "new-contract";
};
const operator = new Operator(game, { note: (text) => current?.notes.push(text) }, want);

const informedEnding = (): boolean => endings.some((e) => e.choice === "broadcast" && e.text.some((l) => /voices go out on every band/.test(l)));
const archiveComplete = (): boolean => storyLogs().every((l) => saves.logs.includes(l.id)) && crewLogs().every((l) => saves.logs.includes(l.id));

const stamp = (): string => {
	const s = Math.floor(clock);
	return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

screen.listeners.push((text, kind) => {
	if (!quiet) console.log(`${stamp()}  ${kind === "alarm" ? "!!" : "  "} ${text}`);
	operator.read(text);
	if (/^New contract\./.test(text)) contract++;
	if (/^Orientation complete\./.test(text)) orientation = true;
	if (/^Unknown (drydock )?command|^Unknown option|^Usage:/.test(text)) odd.push(`${stamp()} ${text}`);
	const log = /^▤ ([A-Z0-9-]+) · /.exec(text);
	if (log !== null) {
		lastRead = { id: log[1]! };
		current?.logs.push(log[1]!);
		if (log[1]!.startsWith("S")) storyReads.push({ id: log[1]!, contract, site: game.mission?.site ?? 0, again: false });
	}
	if (text === "Already in the archive." && lastRead?.id.startsWith("S")) storyReads.at(-1)!.again = true;
	if (current !== null) {
		const lost = /^ DRONE \d \((.+)\) LOST — (.+) $/.exec(text);
		if (lost !== null) current.lost.push(`${lost[1]} (${lost[2]!.toLowerCase()})`);
		const purge = /^PURGE r\d+: (\d+)/.exec(text);
		if (purge !== null) current.kills += Number(purge[1]);
	}
	if (endingText !== null && kind !== "echo") endingText.push(text);
});

function siteStarted(): void {
	const m = game.mission!;
	const placed = m.rooms.findIndex((r) => r.terminal?.story === true);
	current = { contract, site: m.site, name: m.ship, outcome: "playing", scrap: 0, fuel: 0, surveyed: "", drones: 0, lost: [], kills: 0, logs: [], notes: [], seconds: 0, story: null, storyRead: false, storyGuarded: false };
	if (placed >= 0) current.storyGuarded = m.creatures.some((x) => x.node === placed);
	sites.push(current);
}

function siteEnded(): void {
	const m = game.mission!, rec = current!;
	rec.outcome = m.end === "lost" ? "lost" : m.drones.some((d) => d.alive) ? "cleared" : "lost";
	rec.scrap = m.bank.scrap;
	rec.fuel = m.bank.fuel;
	rec.surveyed = `${m.rooms.filter((r) => r.seen).length}/${m.rooms.length}`;
	rec.drones = m.drones.filter((d) => d.alive).length;
	rec.seconds = Math.round(m.t);
	const at = m.rooms.findIndex((r) => r.terminal?.story === true);
	rec.story = at < 0 ? null : m.rooms[at]!.terminal!.log;
	rec.storyRead = at >= 0 && m.rooms[at]!.terminal!.read;
	if (quiet) {
		const camp = game.campaign!;
		console.log(
			`contract ${rec.contract} · site ${String(rec.site).padStart(2)} ${rec.name.padEnd(20)} ${rec.outcome.padEnd(8)} ${String(rec.seconds).padStart(4)} s · rooms ${rec.surveyed.padStart(5)} · +${rec.scrap} scrap +${rec.fuel} fuel · drones ${rec.drones}/3${rec.lost.length ? ` (lost ${rec.lost.join(", ")})` : ""} · kills ${rec.kills} · logs ${rec.logs.join(" ") || "—"} · bank ${camp.scrap} scrap ${camp.fuel} fuel`,
		);
	}
	current = null;
}

let typing: { line: string; left: number } | null = null, lookIn = 0, lastMission: unknown = null, lastEnd: unknown = null, lastMode = game.mode;

function step(dt: number): void {
	clock += dt;
	game.tick(dt);
	const m = game.mission;
	if (m !== lastMission) {
		if (current !== null && lastMission !== null) current.outcome = "abandoned";
		current = null;
		lastMission = m;
		lastEnd = null;
		if (m !== null && m.tutorial === null) siteStarted();
	}
	if (m !== null && m.end !== lastEnd) {
		lastEnd = m.end;
		if (m.end !== null && current !== null) siteEnded();
	}
	if (game.mode !== lastMode) {
		if (game.mode === "ending") endingText = [];
		if (lastMode === "ending" && endingText !== null) endingText = null;
		lastMode = game.mode;
	}
	if (typing !== null) {
		typing.left -= dt;
		if (typing.left > 0) return;
		const { line } = typing;
		typing = null;
		if (!quiet) console.log(`${stamp()}  > ${line}`);
		if (game.mode === "ending" && /^(deliver|broadcast)$/.test(line)) endings.push({ contract, choice: line, text: endingText ?? [] });
		game.command(line);
		const urgent = operator.takeUrgent();
		if (urgent !== null) typing = { line: urgent, left: typingTime(urgent) };
		return;
	}
	lookIn -= dt;
	if (lookIn > 0) return;
	const line = operator.takeUrgent() ?? operator.next();
	if (line === null) lookIn = LOOK_AGAIN;
	else typing = { line, left: typingTime(line) };
}

const finished = (): boolean => {
	const done = archiveComplete() && orientation && informedEnding() && game.mode !== "mission";
	const contractOver = game.mode === "over" || (game.campaign?.ended === true && (game.mode === "drydock" || game.mode === "ending"));
	return done || (want() === "stop" && contractOver);
};
const LIMIT = 3600 * Number(option("hours") ?? 40);

game.showMenu();
console.log(`Playthrough · seed ${seed} · ${fast ? "as fast as possible" : `${speed}× real time`} · up to ${contracts} contracts`);
let wall = performance.now();
while (!finished() && clock < LIMIT) {
	if (fast) {
		for (let i = 0; i < 600; i++) step(STEP);
		await new Promise((done) => setImmediate(done));
		await game.ready();
	} else {
		await new Promise((done) => setTimeout(done, 16));
		const now = performance.now();
		let dt = Math.min(1, ((now - wall) / 1000) * speed);
		wall = now;
		while (dt > 0) {
			step(Math.min(0.05, dt));
			dt -= 0.05;
		}
		await game.ready();
	}
}

const placedStory = sites.filter((s) => s.story !== null);
console.log(`Story terminals read: ${placedStory.filter((s) => s.storyRead).length} of ${placedStory.length} placed (${placedStory.filter((s) => s.storyGuarded).length} guarded by a lifeform at the start)`);
const check = (ok: boolean, what: string, detail = ""): { ok: boolean; what: string; detail: string } => ({ ok, what, detail });
const cleared = new Set(sites.filter((s) => s.outcome === "cleared").map((s) => s.site));
const unread = [...storyLogs(), ...crewLogs()].filter((l) => !saves.logs.includes(l.id)).map((l) => l.id);
const orderProblems: string[] = [];
for (let k = 1; k <= contract; k++) {
	const reads = storyReads.filter((r) => r.contract === k && !r.again);
	reads.forEach((r, i) => {
		const log = storyLogs().find((l) => l.id === r.id)!;
		if (i > 0 && r.id < reads[i - 1]!.id) orderProblems.push(`contract ${k}: ${r.id} read after ${reads[i - 1]!.id}`);
		if (r.site < log.from) orderProblems.push(`contract ${k}: ${r.id} read on site ${r.site}, before its site ${log.from}`);
		if (regionOf(r.site).id !== log.region) orderProblems.push(`contract ${k}: ${r.id} (${log.region}) read on site ${r.site}, in ${regionOf(r.site).id}`);
	});
}
const informed = endings.find((e) => e.choice === "broadcast");
const story = storyProblems();
const checks = [
	check(orientation, "Terminal orientation can be finished by doing what each line asks"),
	check(Array.from({ length: FINAL_SITE }, (_, i) => i + 1).every((s) => cleared.has(s)), `Every site from 1 to ${FINAL_SITE} was cleared at least once`, `not cleared: ${Array.from({ length: FINAL_SITE }, (_, i) => i + 1).filter((s) => !cleared.has(s)).join(" ") || "none"}`),
	check(endings.length > 0, "A contract reached the ending on the Bore floor", endings.map((e) => `contract ${e.contract}: ${e.choice}`).join("; ")),
	check(informed === undefined || informed.text.some((l) => /voices go out on every band/.test(l)), `Broadcasting with ${FINAL_LOG} in the archive plays the informed ending`, informed === undefined ? `not exercised: ${FINAL_LOG} was never in the archive at an ending` : ""),
	check(unread.length === 0, `All ${STORY_TOTAL} story logs and ${CREW_TOTAL} crew logs were recovered`, `missing: ${unread.join(" ") || "none"}`),
	check(saves.logs.includes("H-00"), "Orientation's briefing is in the archive"),
	check(orderProblems.length === 0, "Story logs turn up in order, each in its own region and no earlier than its site", orderProblems.join("; ")),
	check(!storyReads.some((r) => r.again), "No story terminal hands over a log the archive already has"),
	check(story.problems.length === 0, "The logs hold together: ids, cast, places, dates and the ending's claims", story.problems.join("; ")),
];

const out = join(PROJECT, ".verify", `playthrough-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(out, { recursive: true });
const byId = new Map([...storyLogs(), ...crewLogs()].map((l) => [l.id, l]));
const firstRead = new Map<string, { contract: number; site: number }>();
for (const s of sites) for (const id of s.logs) if (!firstRead.has(id)) firstRead.set(id, { contract: s.contract, site: s.site });
const storyMd = [
	"# The story as recovered",
	"",
	"Story logs in the order the archive lists them, each with where the operator first read it; then the crew logs by region.",
	"",
	...storyLogs().flatMap((l) => [`## ${l.id} · ${l.title} — ${l.author}`, `*${firstRead.has(l.id) ? `read on site ${firstRead.get(l.id)!.site}, contract ${firstRead.get(l.id)!.contract}` : "never recovered"}*`, "", ...l.lines.map((x) => `> ${x}`), ""]),
	...REGIONS.flatMap((r) => [`## Crew logs · ${r.name}`, "", ...crewLogs().filter((l) => l.region === r.id).flatMap((l) => [`**${l.id} · ${l.title}** — ${l.author} *(${firstRead.has(l.id) ? `site ${firstRead.get(l.id)!.site}, contract ${firstRead.get(l.id)!.contract}` : "never recovered"})*`, "", ...l.lines.map((x) => `> ${x}`), ""])]),
	...endings.flatMap((e) => [`## Ending · contract ${e.contract} · ${e.choice.toUpperCase()}`, "", ...e.text.map((x) => `> ${x}`), ""]),
].join("\n");
const report = [
	`# Playthrough · seed ${seed}`,
	"",
	`${contract} contract${contract === 1 ? "" : "s"}, ${sites.length} sites boarded, ${stamp()} of game time. Story terminals read: ${placedStory.filter((s) => s.storyRead).length} of ${placedStory.length} placed; ${placedStory.filter((s) => s.storyGuarded).length} of them started with a lifeform in the room.`,
	"",
	...checks.map((c) => `- ${c.ok ? "✅" : "❌"} ${c.what}${c.detail && !c.ok ? ` — ${c.detail}` : c.detail ? ` (${c.detail})` : ""}`),
	"",
	"## Story notes",
	"",
	...story.notes.map((n) => `- ${n}`),
	"",
	"## Sites",
	"",
	"| contract | site | name | outcome | time | rooms | scrap | fuel | drones | lost | kills | logs |",
	"|---|---|---|---|---|---|---|---|---|---|---|---|",
	...sites.map((s) => `| ${s.contract} | ${s.site} | ${s.name} | ${s.outcome} | ${s.seconds} s | ${s.surveyed} | ${s.scrap} | ${s.fuel} | ${s.drones}/3 | ${s.lost.join(", ")} | ${s.kills} | ${s.logs.map((id) => `${id}${byId.get(id) ? "" : ""}`).join(" ")} |`),
	"",
	"## What the operator did that the game refused",
	"",
	...(odd.length > 0 ? odd.slice(0, 80).map((o) => `- ${o}`) : ["Nothing."]),
	"",
	"## Notes from the boardings",
	"",
	...sites.flatMap((s) => s.notes.map((n) => `- contract ${s.contract}, site ${s.site}: ${n}`)),
].join("\n");
writeFileSync(join(out, "report.md"), report);
writeFileSync(join(out, "story.md"), storyMd);
writeFileSync(join(out, "archive.json"), JSON.stringify({ archive: saves.logs, endings: saves.ends }, null, 1));

console.log("");
for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.what}${c.ok || !c.detail ? "" : ` — ${c.detail}`}`);
console.log(`\nReport: ${join(out, "report.md")}\nStory:  ${join(out, "story.md")}`);
process.exit(checks.every((c) => c.ok) ? 0 : 1);
