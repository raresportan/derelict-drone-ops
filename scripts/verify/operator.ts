// A careful SCT-7 operator: reads only what the screen shows and plays by typing commands, one line at a time.
import { askedCommand, type Campaign, type Drone, FINAL_LOG, type Game, type Mission, PRICE, repairCost } from "../../src/features/game/shared/index.ts";

/**
 * What the operator may know, all of it on screen: the schematic (rooms, doors and whether they're open), what surveys
 * reported (salvage, fuel, valves, terminals, radiation), the drone cards, lifeforms a drone has in sight, the motion
 * scanner's report, and the log. Never a lifeform out of sight, nor what an unsurveyed room holds.
 */
interface Sight {
	m: Mission;
	visible: Set<number>;
}

type Purpose = "survey" | "gather" | "read" | "park" | "home" | "op";

interface Job {
	room: number;
	purpose: Purpose;
	working: boolean;
	since: number;
}

/**
 * Luring a lifeform out of `lair` down a sealed corridor into room `valve`, then venting that room, or, when `hold` is
 * set and the room has no valve, shutting the lifeform in it.
 */
interface Trap {
	lair: number;
	valve: number;
	hold: boolean;
	corridor: number[];
	doors: number[];
	refuge: number;
	exit: number;
	phase: "clear" | "seal" | "enter" | "lure" | "spring" | "watch" | "check";
	at: number;
	started: number;
	tries: number;
	purged: boolean;
}

/** What the operator remembers about the boarding in progress. */
class Chart {
	readonly m: Mission;
	clear = new Set<number>();
	lair = new Set<number>();
	jobs = new Map<number, Job>();
	trap: Trap | null = null;
	traps = new Map<number, number>();
	cells = new Set<number>();
	snatch: { room: number; via: number; phase: "dock" | "approach" | "dash" | "grab" | "flee"; at: number } | null = null;
	snatched = false;
	grab: { room: number; via: number; door: number; drone: number; phase: "approach" | "enter" | "work" | "leave"; at: number } | null = null;
	grabbed = new Set<number>();
	sealed = false;
	scanned = false;
	closing = new Map<number, number>();
	leaving = false;
	noted = false;
	constructor(m: Mission) {
		this.m = m;
	}
}

/** Things worth reporting from a boarding, for the run's record. */
export interface OperatorEvents {
	note(text: string): void;
}

/** What to do once a contract has been played out: hop on into the deep sectors, start a new contract, or stop. */
export type Next = "more-deep" | "new-contract" | "stop";

/** What a planner returns to mean "busy, look again shortly": nothing to type, but not done either. */
const WAIT = "";

const TYPE_DELAY = { base: 0.35, perChar: 0.045 } as const;

/** How long the operator takes to type `line`, in game seconds. */
export const typingTime = (line: string): number => TYPE_DELAY.base + TYPE_DELAY.perChar * line.length;

/** Plays the game: call `next` whenever it isn't typing; it returns the line to type, or null to watch for now. */
export class Operator {
	readonly game: Game;
	readonly events: OperatorEvents;
	#chart: Chart | null = null;
	#lesson: { step: number; typed: number } | null = null;
	#wantMore: () => Next;
	#chose: { seed: number; site: number } | null = null;
	#fresh = false;

	constructor(game: Game, events: OperatorEvents, wantMore: () => Next) {
		this.game = game;
		this.events = events;
		this.#wantMore = wantMore;
	}

	/** Reads one line of the log as it's printed. */
	read(text: string): void {
		const c = this.#chart, m = this.game.mission;
		if (c === null || m === null || c.m !== m) return;
		const scan = /^MOTION: (?:(\d+) contacts? — (.+)|no movement within (\d+) rooms\.)$/.exec(text);
		if (scan === null) return;
		const wren = m.drones[0]!, range = wren.mk2 ? 5 : 3, near = reach(m, wren.node, range);
		const hits = new Set((scan[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((name) => roomNamed(m, name)));
		for (const r of near.keys()) {
			if (r === m.dock) continue;
			if (hits.has(r)) {
				c.lair.add(r);
				c.clear.delete(r);
			} else {
				c.clear.add(r);
				c.lair.delete(r);
			}
		}
		c.scanned = true;
		if (c.trap !== null) this.#trapScan(c, c.trap, hits);
	}

	next(): string | null {
		const g = this.game;
		switch (g.mode) {
			case "intro":
				return "skip";
			case "menu": {
				if (!g.saves.tutorialDone()) return "1";
				const resume = g.saves.campaign() !== null && !this.#fresh;
				this.#fresh = false;
				return resume ? "3" : "2";
			}
			case "over":
				return this.#wantMore() === "stop" ? null : "contract";
			case "ending":
				return this.#ending();
			case "drydock":
				if (g.drilling) return this.#lessonLine();
				if (g.campaign === null) return null;
				if (g.campaign.ended && this.#wantMore() === "new-contract") {
					this.#fresh = true;
					return "menu";
				}
				return this.#drydock(g.campaign);
			case "mission":
				return g.mission!.tutorial !== null ? this.#lessonLine() : this.#mission(g.mission!);
		}
	}

	#ending(): string | null {
		const g = this.game, camp = g.campaign!;
		if (this.#chose?.seed !== camp.seed || this.#chose.site !== camp.jump) {
			this.#chose = { seed: camp.seed, site: camp.jump };
			return g.saves.archive().includes(FINAL_LOG) ? "broadcast" : "deliver";
		}
		const more = this.#wantMore();
		if (more === "new-contract") this.#fresh = true;
		return more === "more-deep" ? "hop" : more === "new-contract" ? "menu" : null;
	}

	#lessonLine(): string | null {
		const g = this.game, lesson = g.lesson, m = g.mission;
		if (lesson === null) return null;
		const parts = askedCommand(lesson.text).split("; ");
		const repeat = this.#lesson?.step === lesson.step;
		if (m !== null && m.tutorial !== null && m.end === null) {
			const valve = /purge (r\d+)/.exec(lesson.text)?.[1];
			if (valve !== undefined) {
				const room = roomNamed(m, valve), c = this.#chartFor(m);
				const go = parts.map((p) => /^nav (\d) (r\d+)$/.exec(p)).find((x) => x !== null);
				if (go != null) {
					const d = m.drones[Number(go[1]) - 1]!, there = roomNamed(m, go[2]!);
					if (d.node !== there || d.path.length > 0) return d.path.length > 0 ? null : go[0];
				}
				if (c.lair.has(room)) {
					c.lair.delete(room);
					return `purge ${valve}`;
				}
				return m.motionCd > 0 ? null : "motion";
			}
			if (parts.includes("undock")) {
				if (m.drones.some((d) => d.alive && d.node !== m.dock)) return repeat && g.mission!.t - this.#lesson!.typed < 6 ? null : this.#remember(lesson.step, "nav all dock");
				return "undock";
			}
		}
		if (repeat && (m?.t ?? 0) - this.#lesson!.typed < 20) return null;
		return this.#remember(lesson.step, parts.join("; "));
	}

	#remember(step: number, line: string): string {
		this.#lesson = { step, typed: this.game.mission?.t ?? 0 };
		return line;
	}

	#chartFor(m: Mission): Chart {
		if (this.#chart?.m !== m) this.#chart = new Chart(m);
		return this.#chart!;
	}

	#drydock(camp: Campaign): string | null {
		const drones = camp.drones, reserve = 6;
		for (const id of [1, 3, 2]) if (!drones[id - 1]!.alive && camp.scrap >= PRICE.rebuild) return `rebuild ${id}`;
		const repairs = drones.filter((d) => d.alive).reduce((s, d) => s + repairCost(d), 0);
		if (repairs > 0 && camp.scrap >= repairs) return "repair all";
		if (camp.fuel < 1) return camp.scrap >= PRICE.fuel ? "buy fuel" : null;
		const fuelReserve = camp.fuel < 2 ? PRICE.fuel : 0;
		const wish: [number, "mk2" | "armour" | "thrust"][] = [[3, "mk2"], [1, "mk2"], [2, "mk2"], [2, "armour"], [2, "armour"], [2, "thrust"], [2, "thrust"], [1, "armour"], [3, "armour"], [1, "thrust"], [3, "thrust"], [1, "armour"], [3, "armour"]];
		for (const [id, kind] of wish) {
			const d = drones[id - 1]!, owned = kind === "mk2" ? d.mk2 : d[kind] >= 2;
			if (d.alive && !owned && camp.scrap - PRICE[kind] >= reserve + fuelReserve) return `upgrade ${id} ${kind}`;
		}
		if (camp.fuel < 2 && camp.scrap >= PRICE.fuel + reserve) return "buy fuel";
		return "hop";
	}

	#mission(m: Mission): string | null {
		if (m.end !== null) return null;
		const c = this.#chartFor(m);
		const sight: Sight = { m, visible: new Set(m.creatures.filter((x) => x.alive && x.vis).map((x) => x.node)) };
		for (const d of m.drones) {
			if (!d.alive || d.node === m.dock) continue;
			if (sight.visible.has(d.node)) {
				c.lair.add(d.node);
				c.clear.delete(d.node);
			} else if (c.trap === null || !c.trap.corridor.includes(d.node)) {
				c.clear.add(d.node);
				c.lair.delete(d.node);
			}
		}
		this.#settleJobs(c);
		if (!c.sealed) {
			c.sealed = true;
			const open = m.doors.filter((d) => d.open && !d.air).map((d) => d.name);
			if (open.length > 0) return `close ${open.join(" ")}`;
		}
		return this.#escape(c, sight) ?? this.#hygiene(c) ?? this.#plan(c);
	}

	#plan(c: Chart): string | null {
		const m = c.m;
		if (!c.scanned) return m.drones[0]!.alive && m.motionCd === 0 ? "motion" : null;
		if (c.grab !== null) return this.#grab(c) ?? null;
		if (c.snatch !== null) return this.#snatch(c) ?? null;
		if (c.trap !== null) {
			const step = this.#trapStep(c, c.trap);
			if (step !== null) return step;
		}
		const timeUp = m.t > 900 || c.leaving;
		const work = this.#work(c, timeUp);
		if (work !== null) return work;
		if (timeUp) return this.#home(c);
		if (c.trap !== null) return null;
		const explore = this.#explore(c);
		if (explore !== null) return explore === WAIT ? null : explore;
		const busy = [...c.jobs.values()].some((j) => j.purpose !== "home" && j.purpose !== "park") || m.drones.some((d) => d.alive && (d.state === "GATHERING" || d.state === "READING"));
		if (busy) return null;
		return this.#grab(c) ?? (m.coolant > 0 ? null : this.#snatch(c)) ?? this.#home(c);
	}

	#settleJobs(c: Chart): void {
		const m = c.m;
		for (const [id, job] of c.jobs) {
			const d = m.drones[id - 1]!;
			const there = d.node === job.room && d.path.length === 0;
			if (!d.alive || d.state === "BLOCKED" || m.t - job.since > 90) c.jobs.delete(id);
			else if (job.working && d.state !== "GATHERING" && d.state !== "READING") c.jobs.delete(id);
			else if (there && !job.working && (job.purpose === "survey" || job.purpose === "park" || job.purpose === "home" || job.purpose === "op")) c.jobs.delete(id);
		}
	}

	#escape(c: Chart, s: Sight): string | null {
		const m = c.m;
		for (const d of m.drones) {
			if (!d.alive || d.node === m.dock || !s.visible.has(d.node)) continue;
			if (d.id === 2 && c.snatch !== null) continue;
			if (c.grab !== null && c.grab.drone === d.id && m.rooms[d.node]!.cold > 0) continue;
			const job = c.jobs.get(d.id);
			if (job?.purpose === "home" && d.path.length > 0) continue;
			this.events.note(`${d.name} met a lifeform in ${roomName(m, d.node)} and fell back to the dock.`);
			return this.#send(c, d, m.dock, "home", true);
		}
		return null;
	}

	/** Shuts any open door between a room known to be empty and one that isn't, and radiation doors no drone is using. */
	#hygiene(c: Chart): string | null {
		const m = c.m, trap = c.trap, shut: string[] = [];
		for (const [i, door] of m.doors.entries()) {
			if (!door.open || door.air) continue;
			if (trap !== null && (trap.corridor.includes(door.a) || trap.corridor.includes(door.b))) continue;
			if (c.grab !== null && c.grab.door === i) continue;
			if ((c.closing.get(i) ?? -9) > m.t - 1.2) continue;
			const ok = (n: number) => n === m.dock || (c.clear.has(n) && !c.lair.has(n));
			const hot = (n: number) => n !== m.dock && m.rooms[n]!.seen && m.rooms[n]!.rad;
			const used = m.drones.some((d) => d.alive && ([door.a, door.b].includes(d.node) || d.path.some((w) => w.door === i) || [door.a, door.b].includes(c.jobs.get(d.id)?.room ?? -1)));
			if (!ok(door.a) || !ok(door.b) || ((hot(door.a) || hot(door.b)) && !used)) {
				c.closing.set(i, m.t);
				shut.push(door.name);
			}
		}
		return shut.length > 0 ? `close ${shut.join(" ")}` : null;
	}

	/** The rooms drones may pass through: the dock and rooms known empty, outside a trap's corridor. */
	#passable(c: Chart, n: number): boolean {
		return n === c.m.dock || (c.clear.has(n) && !c.lair.has(n) && !(c.trap?.corridor.includes(n) ?? false));
	}

	/** The doors from `from` to `to` through passable rooms, cheapest first (radiation costs more), or null. */
	#route(c: Chart, from: number, to: number, desperate = false): number[] | null {
		const m = c.m, cost = new Map([[from, 0]]), prev = new Map<number, { n: number; door: number }>(), todo = [from];
		while (todo.length > 0) {
			todo.sort((a, b) => cost.get(a)! - cost.get(b)!);
			const n = todo.shift()!;
			if (n === to) break;
			for (const link of m.adj[n]!) {
				if (link.to !== to && !this.#passable(c, link.to)) continue;
				if (link.to === to && !desperate && !this.#passable(c, to) && to !== m.dock) continue;
				const hot = link.to !== m.dock && m.rooms[link.to]!.seen && m.rooms[link.to]!.rad;
				const next = cost.get(n)! + (hot ? 6 : 1);
				if (next < (cost.get(link.to) ?? Infinity)) {
					cost.set(link.to, next);
					prev.set(link.to, { n, door: link.door });
					todo.push(link.to);
				}
			}
		}
		if (from !== to && !prev.has(to)) return null;
		const doors: number[] = [];
		for (let cur = to; cur !== from; cur = prev.get(cur)!.n) doors.unshift(prev.get(cur)!.door);
		return doors;
	}

	#cost(c: Chart, from: number, to: number): number {
		const r = this.#route(c, from, to);
		return r === null ? Infinity : r.length + r.filter((door) => [c.m.doors[door]!.a, c.m.doors[door]!.b].some((n) => n !== c.m.dock && c.m.rooms[n]!.seen && c.m.rooms[n]!.rad)).length * 3;
	}

	/** Opens what's shut on the way and sends drone `d` to `room`. */
	#send(c: Chart, d: Drone, room: number, purpose: Purpose, desperate = false): string | null {
		const m = c.m;
		if (d.node === room && d.path.length === 0) {
			c.jobs.set(d.id, { room, purpose, working: false, since: m.t });
			return null;
		}
		const route = this.#route(c, d.node, room, desperate);
		if (route === null) return null;
		const shut = route.filter((i) => !m.doors[i]!.open).map((i) => m.doors[i]!.name);
		c.jobs.set(d.id, { room, purpose, working: false, since: m.t });
		return `${shut.length > 0 ? `open ${shut.join(" ")}; ` : ""}nav ${d.id} ${roomName(m, room)}`;
	}

	#idle(c: Chart, d: Drone): boolean {
		return d.alive && d.path.length === 0 && !c.jobs.has(d.id) && (d.state === "IDLE" || d.state === "DOCKED" || d.state === "BLOCKED");
	}

	#reserved(c: Chart, d: Drone): boolean {
		return c.trap !== null && (d.id === 1 || d.id === 3);
	}

	/** Jobs on rooms already known: finish what drones arrived for, read terminals, gather, bank cargo, leave radiation. */
	#work(c: Chart, timeUp: boolean): string | null {
		const m = c.m;
		for (const [id, job] of c.jobs) {
			const d = m.drones[id - 1]!;
			if (job.working || d.node !== job.room || d.path.length > 0) continue;
			const r = m.rooms[job.room];
			if (job.purpose === "gather") {
				job.working = true;
				if (r !== undefined && r.items.length > 0) return `gather ${id}`;
			}
			if (job.purpose === "read") {
				job.working = true;
				if (r?.terminal?.read === false) return `read ${id}`;
			}
		}
		for (const d of m.drones) {
			if (!this.#idle(c, d) || d.node === m.dock || this.#reserved(c, d)) continue;
			const r = m.rooms[d.node]!;
			if (r.rad || d.hull < 35 || timeUp) {
				const refuge = d.hull < 35 || timeUp ? m.dock : this.#nearest(c, d.node, (n) => n === m.dock || !m.rooms[n]!.rad);
				const line = refuge === null ? null : this.#send(c, d, refuge, refuge === m.dock ? "home" : "park");
				if (line !== null) return line;
			}
		}
		if (timeUp) return null;
		const taken = new Set([...c.jobs.values()].map((j) => `${j.purpose}:${j.room}`));
		const hands = (prefer: number[]) => prefer.map((id) => m.drones[id - 1]!).filter((d) => this.#idle(c, d) && d.hull >= 35 && !this.#reserved(c, d));
		const jobs: { room: number; purpose: Purpose; prefer: number[] }[] = [];
		for (const [i, r] of m.rooms.entries()) {
			if (!r.seen || !this.#passable(c, i)) continue;
			if (r.terminal?.read === false) jobs.push({ room: i, purpose: "read", prefer: [3, 2, 1] });
			if (r.items.length > 0) jobs.push({ room: i, purpose: "gather", prefer: [2, 3, 1] });
		}
		let best: { d: Drone; room: number; purpose: Purpose; cost: number } | null = null;
		for (const job of jobs) {
			if (taken.has(`${job.purpose}:${job.room}`)) continue;
			for (const d of hands(job.prefer)) {
				if (m.rooms[job.room]!.rad && d.hull < 60) continue;
				const cost = this.#cost(c, d.node, job.room) + job.prefer.indexOf(d.id) * 2;
				if (cost < (best?.cost ?? Infinity)) best = { d, room: job.room, purpose: job.purpose, cost };
			}
		}
		if (best !== null) {
			if (best.d.node === best.room) {
				c.jobs.set(best.d.id, { room: best.room, purpose: best.purpose, working: true, since: m.t });
				return `${best.purpose} ${best.d.id}`;
			}
			const line = this.#send(c, best.d, best.room, best.purpose);
			if (line !== null) return line;
		}
		for (const d of m.drones) {
			if (this.#idle(c, d) && d.node !== m.dock && (d.cargo > 0 || d.fuel > 0) && !this.#reserved(c, d)) {
				const line = this.#send(c, d, m.dock, "home");
				if (line !== null) return line;
			}
		}
		return null;
	}

	/** The way home through any rooms at all, for a drone the known-safe rooms can't bring back. */
	#blindHome(c: Chart, d: Drone): string | null {
		const m = c.m, cleared = c.clear, lair = c.lair, trap = c.trap;
		c.clear = new Set(m.rooms.map((_, i) => i));
		c.lair = new Set();
		c.trap = null;
		const line = this.#send(c, d, m.dock, "home", true);
		c.clear = cleared;
		c.lair = lair;
		c.trap = trap;
		if (line !== null) this.events.note(`${d.name} came home the risky way: no known-safe route.`);
		return line;
	}

	#nearest(c: Chart, from: number, want: (n: number) => boolean): number | null {
		let best: number | null = null, cost = Infinity;
		for (let n = 0; n <= c.m.rooms.length; n++) {
			if (!want(n) || !this.#passable(c, n)) continue;
			const k = this.#cost(c, from, n);
			if (k < cost) {
				cost = k;
				best = n;
			}
		}
		return best;
	}

	/** Pushes into rooms nobody has seen: survey rooms the scanner cleared, scan from the edge, or trap a lifeform in the way. */
	#explore(c: Chart): string | null {
		const m = c.m, wren = m.drones[0]!;
		const targeted = new Set([...c.jobs.values()].map((j) => j.room));
		const unseen = m.rooms.map((_, i) => i).filter((i) => c.clear.has(i) && !c.lair.has(i) && !m.rooms[i]!.seen && !targeted.has(i));
		const scouts = [wren, m.drones[2]!, m.drones[1]!].filter((d) => this.#idle(c, d) && d.hull >= 35 && !this.#reserved(c, d));
		let pick: { d: Drone; i: number; k: number } | null = null;
		for (const d of scouts) for (const i of unseen) {
			const k = this.#cost(c, d.node, i) + (d.id === 1 ? 0 : 1);
			if (k < (pick?.k ?? Infinity)) pick = { d, i, k };
		}
		if (pick !== null) return this.#send(c, pick.d, pick.i, "survey") ?? WAIT;
		if (unseen.some((i) => m.drones.some((d) => d.alive && this.#cost(c, d.node, i) < Infinity))) return WAIT;
		if ([...targeted].some((i) => i !== m.dock && !m.rooms[i]!.seen)) return WAIT;
		if (!wren.alive) return null;
		const frontier = new Set<number>();
		for (let n = 0; n <= m.rooms.length; n++) {
			if (!this.#passable(c, n)) continue;
			for (const link of m.adj[n]!) if (link.to !== m.dock && !c.clear.has(link.to) && !c.lair.has(link.to)) frontier.add(link.to);
		}
		if (frontier.size > 0) {
			const range = wren.mk2 ? 5 : 3;
			let best: { at: number; k: number } | null = null;
			for (let n = 0; n <= m.rooms.length; n++) {
				if (!this.#passable(c, n) || (n !== m.dock && m.rooms[n]!.rad)) continue;
				const near = reach(m, n, range), covered = [...frontier].filter((f) => near.has(f)).length;
				if (covered === 0) continue;
				const k = (wren.node === n ? 0 : this.#cost(c, wren.node, n)) - covered * 0.5;
				if (k < (best?.k ?? Infinity)) best = { at: n, k };
			}
			if (best !== null) {
				if (wren.node === best.at && wren.path.length === 0) return m.motionCd > 0 || wren.state === "READING" || wren.state === "GATHERING" ? WAIT : "motion";
				if (this.#idle(c, wren)) return this.#send(c, wren, best.at, "park") ?? WAIT;
				return WAIT;
			}
		}
		return this.#planTrap(c);
	}

	/** Picks a lifeform on the edge to lure into a valve room, when there's a valve, a corridor and somewhere for BUOY to hide. */
	#planTrap(c: Chart): string | null {
		const m = c.m, wren = m.drones[0]!, buoy = m.drones[2]!;
		if (!wren.alive || !buoy.alive || buoy.hull < 40 || m.t > 780) return null;
		const range = wren.mk2 ? 5 : 3, lureReach = buoy.mk2 ? 8 : 5, longest = lureReach;
		const valves = m.rooms.map((_, i) => i).filter((i) => this.#passable(c, i) && m.rooms[i]!.seen && m.rooms[i]!.purge && !m.rooms[i]!.rad);
		const holds = m.rooms.map((_, i) => i).filter((i) => !valves.includes(i) && this.#spareRoom(c, i));
		let best: (Trap & { k: number }) | null = null;
		for (const lair of c.lair) {
			if ((c.traps.get(lair) ?? 0) >= 2 || c.cells.has(lair)) continue;
			if (!m.adj[lair]!.some((l) => this.#passable(c, l.to) && l.to !== m.dock)) continue;
			const prev = new Map<number, { n: number; door: number } | null>([[lair, null]]), todo = [lair];
			while (todo.length > 0) {
				const n = todo.shift()!;
				for (const link of m.adj[n]!) {
					if (prev.has(link.to) || link.to === m.dock || !this.#passable(c, link.to) || m.rooms[link.to]!.rad) continue;
					prev.set(link.to, { n, door: link.door });
					todo.push(link.to);
				}
			}
			for (const valve of [...valves, ...holds]) {
				if (!prev.has(valve)) continue;
				const hold = !valves.includes(valve);
				if (hold && !m.adj[lair]!.some((l) => l.to !== valve && l.to !== m.dock && this.#passable(c, l.to))) continue;
				const corridor: number[] = [], doors: number[] = [];
				for (let cur: number = valve; cur !== lair; cur = prev.get(cur)!.n) {
					corridor.unshift(cur);
					doors.unshift(prev.get(cur)!.door);
				}
				corridor.unshift(lair);
				if (doors.length > longest) continue;
				const airlock = m.doors.findIndex((d) => d.air), home = corridor.indexOf(m.start);
				if (home > 0 && home < corridor.length - 1) {
					const k = doors.length * 3 + (hold ? 4 : 0) + 2 + (m.rooms[valve]!.purgeUsed ? m.rooms[valve]!.recharge / 10 : 0);
					if (k < (best?.k ?? Infinity)) best = { lair, valve, hold, corridor, doors, refuge: m.dock, exit: airlock, phase: "clear", at: m.t, started: m.t, tries: 0, purged: false, k };
				}
				for (const link of m.adj[valve]!) {
					if (corridor.includes(link.to) || !this.#passable(c, link.to) || (link.to !== m.dock && m.rooms[link.to]!.rad)) continue;
					if (!reach(m, link.to, range).has(valve)) continue;
					const k = doors.length * 3 + (hold ? 4 : 0) + (m.rooms[valve]!.purgeUsed ? m.rooms[valve]!.recharge / 10 : 0) + this.#cost(c, buoy.node, link.to) + this.#cost(c, wren.node, link.to);
					if (k < Infinity && k < (best?.k ?? Infinity)) best = { lair, valve, hold, corridor, doors, refuge: link.to, exit: link.door, phase: "clear", at: m.t, started: m.t, tries: 0, purged: false, k };
				}
			}
		}
		if (best === null) return null;
		if (!best.hold && m.rooms[best.valve]!.purgeUsed) return WAIT;
		const { k: _, ...trap } = best;
		c.traps.set(trap.lair, (c.traps.get(trap.lair) ?? 0) + 1);
		c.trap = trap;
		this.events.note(`Trap: lure the lifeform in ${roomName(m, trap.lair)} into ${roomName(m, trap.valve)} and ${trap.hold ? "shut it in" : "vent it"} (BUOY hides in ${roomName(m, trap.refuge)}).`);
		return this.#trapStep(c, trap) ?? WAIT;
	}

	/**
	 * Whether room `i` can become a holding cell: surveyed, emptied, no radiation, not the airlock room, and every other
	 * room drones use still reachable from the dock without it.
	 */
	#spareRoom(c: Chart, i: number): boolean {
		const m = c.m, r = m.rooms[i]!;
		if (!this.#passable(c, i) || !r.seen || r.rad || r.items.length > 0 || r.terminal?.read === false || i === m.start) return false;
		if (m.drones.some((d) => d.alive && d.node === i) || [...c.jobs.values()].some((j) => j.room === i)) return false;
		const seen = new Set([m.dock]), todo = [m.dock];
		while (todo.length > 0) {
			const n = todo.shift()!;
			for (const link of m.adj[n]!) {
				if (link.to === i || seen.has(link.to) || !this.#passable(c, link.to)) continue;
				seen.add(link.to);
				todo.push(link.to);
			}
		}
		return m.rooms.every((_, k) => k === i || !this.#passable(c, k) || seen.has(k));
	}

	#trapStep(c: Chart, t: Trap): string | null {
		const m = c.m, wren = m.drones[0]!, buoy = m.drones[2]!, name = (i: number) => m.doors[i]!.name;
		const at = (d: Drone, room: number) => d.alive && d.node === room && d.path.length === 0;
		if ((!buoy.alive || !wren.alive) && t.phase !== "check") return this.#endTrap(c, t, "a drone it needs is gone");
		if (m.t - t.started > 150 && t.phase !== "check") return this.#endTrap(c, t, "it took too long");
		switch (t.phase) {
			case "clear": {
				for (const d of m.drones) {
					if (d.alive && t.corridor.includes(d.node) && d.id === 2) {
						if (d.path.length > 0 || d.state === "GATHERING" || d.state === "READING") return null;
						return this.#sendThrough(c, d, m.dock, t) ?? this.#endTrap(c, t, "MOTH can't leave the corridor");
					}
				}
				for (const d of [wren, buoy]) {
					if (!at(d, t.refuge)) {
						if (c.jobs.get(d.id)?.purpose === "op" && d.path.length > 0) continue;
						if (d.path.length > 0 || d.state === "GATHERING" || d.state === "READING") return null;
						const line = this.#sendThrough(c, d, t.refuge, t);
						if (line === null) return this.#endTrap(c, t, "no way to the refuge");
						return line;
					}
				}
				if (!at(wren, t.refuge) || !at(buoy, t.refuge)) return null;
				t.phase = "seal";
				return this.#trapStep(c, t);
			}
			case "seal": {
				const shut: string[] = [], open: string[] = [];
				for (const room of t.corridor.slice(1)) {
					for (const link of m.adj[room]!) {
						const door = m.doors[link.door]!;
						const keep = t.doors.includes(link.door) || link.door === t.exit;
						if (!keep && door.open) shut.push(door.name);
						if (keep && link.door !== t.doors[0] && !door.open) open.push(door.name);
					}
				}
				t.phase = "enter";
				const parts = [...(shut.length > 0 ? [`close ${[...new Set(shut)].join(" ")}`] : []), ...(open.length > 0 ? [`open ${[...new Set(open)].join(" ")}`] : [])];
				if (parts.length > 0) return parts.join("; ");
				return this.#trapStep(c, t);
			}
			case "enter": {
				if (t.corridor.slice(1).some((room) => m.adj[room]!.some((l) => m.doors[l.door]!.open && !t.doors.includes(l.door) && l.door !== t.exit))) {
					t.phase = "seal";
					return null;
				}
				if (at(buoy, t.valve)) {
					t.phase = "spring";
					t.at = m.t;
					return `lure; nav 3 ${roomName(m, t.refuge)}`;
				}
				if (buoy.path.length > 0) return null;
				c.jobs.set(3, { room: t.valve, purpose: "op", working: false, since: m.t });
				return `${m.doors[t.exit]!.open ? "" : `open ${name(t.exit)}; `}nav 3 ${roomName(m, t.valve)}`;
			}
			case "spring": {
				if (!at(buoy, t.refuge)) return m.t - t.at > 8 ? this.#endTrap(c, t, "BUOY didn't get out") : null;
				t.phase = "watch";
				t.at = m.t;
				return `${m.doors[t.exit]!.air ? "" : `close ${name(t.exit)}; `}open ${name(t.doors[0]!)}`;
			}
			case "watch":
				if (m.t - t.at > 30) {
					t.phase = "check";
					return null;
				}
				return m.t - t.at > 2 && m.motionCd === 0 ? "motion" : null;
			case "check": {
				const lock = t.doors.at(-1)!;
				if (t.hold && t.purged && m.doors[lock]!.open) {
					if ((c.closing.get(lock) ?? -9) > m.t - 1.2) return null;
					c.closing.set(lock, m.t);
					return `close ${name(lock)}`;
				}
				return m.drones[0]!.alive ? (m.motionCd === 0 ? "motion" : null) : this.#endTrap(c, t, "no scanner to check the result");
			}
			case "lure":
				return null;
		}
	}

	#sendThrough(c: Chart, d: Drone, room: number, t: Trap): string | null {
		const saved = c.trap;
		c.trap = { ...t, corridor: t.corridor.filter((r) => r === t.lair || r === t.valve) };
		const line = this.#send(c, d, room, "op");
		c.trap = saved;
		return line;
	}

	/** Reads the scanner while a trap is set: vent the valve room once the lifeform's in it, then check what's left. */
	#trapScan(c: Chart, t: Trap, hits: Set<number>): void {
		const m = c.m;
		if (t.phase === "watch" && hits.has(t.valve)) {
			t.purged = true;
			t.phase = "check";
			this.#urgent = t.hold ? `close ${m.doors[t.doors.at(-1)!]!.name}` : `purge ${roomName(m, t.valve)}`;
			c.closing.set(t.doors.at(-1)!, m.t);
			return;
		}
		if (t.phase === "check") {
			const near = reach(m, m.drones[0]!.node, m.drones[0]!.mk2 ? 5 : 3);
			for (const r of t.corridor) {
				if (near.has(r)) continue;
				c.clear.delete(r);
				c.lair.delete(r);
			}
			const left = [...hits].filter((r) => t.corridor.includes(r));
			if (t.hold && t.purged && m.doors[t.doors.at(-1)!]!.open) return;
			if (t.hold && t.purged) c.cells.add(t.valve);
			this.events.note(t.purged ? `${t.hold ? "Shut a lifeform in" : "Vented"} ${roomName(m, t.valve)}${left.some((r) => r !== t.valve || !t.hold) ? `; still moving in ${left.filter((r) => r !== t.valve || !t.hold).map((r) => roomName(m, r)).join(", ")}` : `; ${roomName(m, t.lair)} is clear`}.` : `The lifeform in ${roomName(m, t.lair)} didn't take the bait.`);
			c.trap = null;
			c.jobs.delete(1);
			c.jobs.delete(3);
		}
	}

	#urgent: string | null = null;

	/** A line that can't wait for the next look at the screen, such as venting a room the scanner just lit. */
	takeUrgent(): string | null {
		const line = this.#urgent;
		this.#urgent = null;
		return line;
	}

	#endTrap(c: Chart, t: Trap, why: string): string | null {
		this.events.note(`Trap on ${roomName(c.m, t.lair)} abandoned: ${why}.`);
		t.phase = "check";
		return null;
	}

	/**
	 * Chill and grab: freeze a lair next to the known rooms, slip a drone in past the torpid lifeform to read its
	 * terminal and take what's there, and shut the door on the way out before the room thaws.
	 */
	#grab(c: Chart): string | null {
		const m = c.m;
		if (c.grab === null) {
			if (m.coolant <= 0 || m.t > 820) return null;
			const depth = reach(m, m.start, 99);
			let best: { room: number; via: number; door: number; drone: number; k: number } | null = null;
			for (const room of c.lair) {
				if (c.grabbed.has(room)) continue;
				const r = m.rooms[room]!;
				if (r.seen && r.terminal?.read !== false && r.items.length === 0) continue;
				for (const link of m.adj[room]!) {
					if (link.to === m.dock || !this.#passable(c, link.to) || m.rooms[link.to]!.rad) continue;
					for (const id of [2, 3, 1]) {
						const d = m.drones[id - 1]!;
						if (!this.#idle(c, d) || d.hull < 50) continue;
						const cost = this.#cost(c, d.node, link.to);
						const k = (depth.get(room) ?? 0) * 10 - cost - (id === 2 ? 0 : 2);
						if (cost < Infinity && k > (best?.k ?? -Infinity)) best = { room, via: link.to, door: link.door, drone: id, k };
					}
				}
			}
			if (best === null) return null;
			c.grabbed.add(best.room);
			c.grab = { room: best.room, via: best.via, door: best.door, drone: best.drone, phase: "approach", at: m.t };
			this.events.note(`Chill and grab: freeze ${roomName(m, best.room)} and send ${m.drones[best.drone - 1]!.name} in past what's there.`);
		}
		const g = c.grab, d = m.drones[g.drone - 1]!, r = m.rooms[g.room]!, door = m.doors[g.door]!;
		const done = (why: string): null => {
			this.events.note(`${d.name} ${why} in ${roomName(m, g.room)}.`);
			c.grab = null;
			c.jobs.delete(d.id);
			return null;
		};
		if (!d.alive) return done("was lost");
		switch (g.phase) {
			case "approach":
				if (d.node === g.via && d.path.length === 0) {
					g.phase = "enter";
					g.at = m.t;
					return `chill ${roomName(m, g.room)}; open ${door.name}; nav ${d.id} ${roomName(m, g.room)}`;
				}
				if (d.path.length > 0) return null;
				return this.#send(c, d, g.via, "op") ?? done("couldn't get next to the lair");
			case "enter":
				if (r.cold < 6) {
					g.phase = "leave";
					return `nav ${d.id} ${roomName(m, g.via)}`;
				}
				if (d.node !== g.room || d.path.length > 0) return null;
				g.phase = "work";
				return this.#grabWork(c, d, g.room);
			case "work": {
				if (d.state === "READING" || d.state === "GATHERING") {
					if (r.cold < 3) {
						g.phase = "leave";
						return `nav ${d.id} ${roomName(m, g.via)}`;
					}
					return null;
				}
				const next = r.cold > 6 ? this.#grabWork(c, d, g.room) : null;
				if (next !== null) return next;
				g.phase = "leave";
				return `nav ${d.id} ${roomName(m, g.via)}`;
			}
			case "leave":
				if (d.node !== g.via || d.path.length > 0) return d.path.length > 0 || d.node === g.via ? null : `${door.open ? "" : `open ${door.name}; `}nav ${d.id} ${roomName(m, g.via)}`;
				if (door.open) return `close ${door.name}`;
				return done(r.terminal?.read === true || r.items.length === 0 ? "got in and out" : "ran out of cold");
		}
	}

	#grabWork(c: Chart, d: Drone, room: number): string | null {
		const r = c.m.rooms[room]!;
		if (r.terminal?.read === false) return `read ${d.id}`;
		if (r.items.length > 0) return `gather ${d.id}`;
		return null;
	}

	/**
	 * The last move before lifting off: with everyone else docked, an armoured MOTH dashes into the deepest room a
	 * lifeform holds, reads its terminal (and grabs what's there if the hull allows), and runs for the dock, where
	 * lifeforms never follow.
	 */
	#snatch(c: Chart): string | null {
		const m = c.m, moth = m.drones[1]!;
		if (c.snatch === null) {
			if (c.snatched || !moth.alive || moth.hull < 85 || moth.armour + (moth.mk2 ? 1 : 0) < 2 || m.t > 600) return null;
			const depth = reach(m, m.start, 99);
			let best: { room: number; via: number; k: number } | null = null;
			for (const room of c.lair) {
				if (c.cells.has(room)) continue;
				const r = m.rooms[room]!;
				if (r.seen && r.terminal?.read !== false) continue;
				for (const link of m.adj[room]!) {
					if (link.to === m.dock || !this.#passable(c, link.to) || m.rooms[link.to]!.rad) continue;
					const k = (depth.get(room) ?? 0) * 10 - this.#cost(c, m.dock, link.to);
					if (this.#cost(c, m.dock, link.to) < Infinity && k > (best?.k ?? -Infinity)) best = { room, via: link.to, k };
				}
			}
			if (best === null) return null;
			c.snatched = true;
			c.snatch = { room: best.room, via: best.via, phase: "dock", at: m.t };
			this.events.note(`Smash and grab: MOTH dashes into ${roomName(m, best.room)}, past whatever is in there, for its terminal.`);
		}
		const g = c.snatch, door = m.adj[g.room]!.find((l) => l.to === g.via)!.door;
		const flee = (): string => {
			g.phase = "flee";
			c.jobs.set(2, { room: m.dock, purpose: "home", working: false, since: m.t });
			return "nav 2 dock";
		};
		if (!moth.alive) {
			this.events.note(`MOTH didn't make it out of ${roomName(m, g.room)}.`);
			c.snatch = null;
			return null;
		}
		switch (g.phase) {
			case "dock": {
				for (const d of m.drones) {
					if (d.id === 2 || !d.alive || d.node === m.dock) continue;
					if (d.path.length > 0) return null;
					return this.#send(c, d, m.dock, "home", true) ?? this.#blindHome(c, d);
				}
				if (moth.node !== g.via || moth.path.length > 0) return moth.path.length > 0 ? null : this.#send(c, moth, g.via, "op");
				g.phase = "approach";
				return this.#snatch(c);
			}
			case "approach":
				g.phase = "dash";
				g.at = m.t;
				return `open ${m.doors[door]!.name}; nav 2 ${roomName(m, g.room)}`;
			case "dash":
				if (moth.hull < 35 || m.t - g.at > 8) return flee();
				if (moth.node !== g.room || moth.path.length > 0) return null;
				g.phase = "grab";
				if (m.rooms[g.room]!.terminal?.read === false) return "read 2";
				return m.rooms[g.room]!.items.length > 0 && moth.hull > 60 ? "gather 2" : flee();
			case "grab":
				if (moth.hull < 30) return flee();
				if (moth.state === "READING" || moth.state === "GATHERING") return null;
				if (m.rooms[g.room]!.items.length > 0 && moth.hull > 60) return "gather 2";
				return flee();
			case "flee":
				if (moth.node !== m.dock) return moth.path.length > 0 ? null : (this.#send(c, moth, m.dock, "home", true) ?? this.#blindHome(c, moth));
				this.events.note(`MOTH is back from ${roomName(m, g.room)} with ${Math.ceil(moth.hull)}% hull.`);
				for (const r of m.rooms.keys()) c.clear.delete(r);
				c.snatch = null;
				c.leaving = true;
				return null;
		}
	}

	/** Brings everyone home and lifts off once there's nothing left worth doing. */
	#home(c: Chart): string | null {
		const m = c.m;
		if (c.trap !== null && c.trap.phase !== "watch" && c.trap.phase !== "check") {
			this.#endTrap(c, c.trap, "time to leave");
			c.trap = null;
		}
		if (!c.noted) {
			c.noted = true;
			const unknown = m.rooms.map((_, i) => i).filter((i) => !c.clear.has(i) && !c.lair.has(i));
			const name = (list: number[]) => list.map((i) => roomName(m, i)).join(" ") || "none";
			this.events.note(`Leaving at ${Math.round(m.t)} s: lifeforms in ${name([...c.lair])}; never scanned ${name(unknown)}; WREN ${m.drones[0]!.alive ? `in ${roomName(m, m.drones[0]!.node)}` : "lost"}.`);
		}
		if (m.drones.some((d) => d.alive && (d.state === "GATHERING" || d.state === "READING"))) return null;
		for (const d of m.drones) {
			if (!d.alive || d.node === m.dock) continue;
			if (d.path.length > 0) return null;
			const line = this.#send(c, d, m.dock, "home", true) ?? this.#blindHome(c, d);
			if (line !== null) return line;
		}
		return "undock";
	}
}

/** Every node within `range` doors of `from`, through any door, as the motion scanner counts. */
export function reach(m: Mission, from: number, range: number): Map<number, number> {
	const seen = new Map([[from, 0]]), todo = [from];
	while (todo.length > 0) {
		const n = todo.shift()!;
		if (seen.get(n)! >= range) continue;
		for (const link of m.adj[n]!) {
			if (!seen.has(link.to)) {
				seen.set(link.to, seen.get(n)! + 1);
				todo.push(link.to);
			}
		}
	}
	return seen;
}

export const roomName = (m: Mission, n: number): string => (n === m.dock ? "dock" : `r${m.rooms[n]!.num}`);
const roomNamed = (m: Mission, name: string): number => (name === "dock" ? m.dock : m.rooms.findIndex((r) => `r${r.num}` === name));
