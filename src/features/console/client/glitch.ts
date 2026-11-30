import { type Game, type Mission, roomThreat, torpid } from "../../game/shared/index.ts";
import type { Beeper } from "./audio.ts";

const FRAME = 0.045;
const GAP = 1.4;

const rand = (a: number, b: number): number => a + Math.random() * (b - a);

/** How tense a boarding is, 0 to 1: lifeforms sensed or in sight, how close they are to a drone, radiation and failing hulls. */
export function tension(m: Mission): number {
	if (m.end !== null) return 0;
	const occupied = new Set(m.drones.filter((d) => d.alive && d.node !== m.dock).map((d) => d.node));
	let t = 0.12, suspicion = 0, sight = 0;
	for (const i of m.suspect.keys()) suspicion = Math.max(suspicion, roomThreat(m, i).suspected);
	for (const c of m.creatures) {
		if (!c.alive || !c.vis) continue;
		const near = occupied.has(c.node) ? 1 : m.adj[c.node]?.some((l) => occupied.has(l.to) && m.doors[l.door]!.open) ? 0.7 : 0.35;
		sight = Math.max(sight, torpid(m, c) ? near * 0.3 : near);
	}
	t += 0.3 * suspicion + 0.65 * sight;
	if (m.drones.some((d) => d.alive && d.node !== m.dock && m.rooms[d.node]!.rad)) t += 0.15;
	if (m.drones.some((d) => d.alive && d.hull < 40)) t += 0.1;
	return Math.min(1, t);
}

/**
 * The tube losing its grip now and then: the picture jumps sideways, the phosphor splits, a torn band rolls through and the
 * schematic's scanlines slip. Rare while a boarding is quiet, frequent and harder when a lifeform is close, and forced
 * when one is first sighted, a drone is struck or a drone is lost.
 */
export class Glitch {
	readonly #screen: HTMLElement;
	readonly #canvas: HTMLCanvasElement;
	readonly #beeper: Beeper;
	readonly #off: boolean;
	#left = 0;
	#strength = 0;
	#frame = 0;
	#quiet = 0;
	#slices: { y: number; h: number; dx: number }[] = [];
	#seen = 0;
	#alive = 0;
	#struck = false;
	#mission: Mission | null = null;

	constructor(doc: Document, canvas: HTMLCanvasElement, beeper: Beeper, reduced: boolean) {
		this.#screen = doc.getElementById("screen")!;
		this.#canvas = canvas;
		this.#beeper = beeper;
		this.#off = reduced;
	}

	/** Advances by `dt` seconds after the frame is drawn: maybe starts a burst, and tears the schematic while one runs. */
	update(game: Game, dt: number): void {
		const m = game.mode === "mission" ? game.mission : null;
		if (this.#off || m === null) {
			this.#mission = null;
			if (this.#left > 0) this.#stop();
			return;
		}
		const seen = m.creatures.filter((c) => c.alive && c.vis).length, alive = m.drones.filter((d) => d.alive).length, struck = m.drones.some((d) => d.alive && d.hit > 0);
		if (this.#mission === m) {
			if (alive < this.#alive) this.#start(1);
			else if (struck && !this.#struck) this.#start(0.7);
			else if (seen > this.#seen) this.#start(0.6);
		}
		this.#mission = m;
		this.#seen = seen;
		this.#alive = alive;
		this.#struck = struck;

		this.#quiet = Math.max(0, this.#quiet - dt);
		const t = tension(m);
		if (this.#left <= 0 && this.#quiet <= 0 && Math.random() < (0.015 + 0.3 * t * t) * dt) this.#start(Math.min(1, rand(0.15, 0.45) + t * 0.5));
		if (this.#left <= 0) return;

		this.#left -= dt;
		this.#frame -= dt;
		if (this.#left <= 0) return this.#stop();
		if (this.#frame <= 0) this.#jolt();
		this.#tear();
	}

	#start(strength: number): void {
		this.#strength = Math.max(strength, this.#left > 0 ? this.#strength : 0);
		this.#left = Math.max(this.#left, 0.07 + 0.28 * this.#strength);
		this.#quiet = GAP * (1 - this.#strength * 0.5);
		this.#frame = 0;
		this.#screen.classList.add("glitch");
		if (this.#strength > 0.45) this.#beeper.play("glitch");
	}

	#stop(): void {
		this.#left = 0;
		this.#slices = [];
		this.#screen.classList.remove("glitch");
	}

	/** A new frame of the burst: where the picture sits, how far the phosphor splits, and where the torn band runs. */
	#jolt(): void {
		const s = this.#strength, style = this.#screen.style, h = this.#canvas.height;
		this.#frame = FRAME * rand(0.6, 1.4);
		const still = Math.random() < 0.3;
		style.setProperty("--gx", `${still ? 0 : rand(-1, 1) * (2 + 9 * s)}px`);
		style.setProperty("--gk", `${still ? 0 : rand(-1, 1) * 1.6 * s}deg`);
		style.setProperty("--ga", `${(1 + 3 * s) * (Math.random() < 0.5 ? -1 : 1)}px`);
		style.setProperty("--gb", `${1 + rand(0, 0.5) * s}`);
		style.setProperty("--gt", `${rand(0, 92)}%`);
		style.setProperty("--gh", `${rand(1.5, 4 + 9 * s)}%`);
		style.setProperty("--gd", `${rand(-1, 1) * 24 * s}px`);
		this.#slices = Array.from({ length: Math.ceil(1 + 4 * s * Math.random()) }, () => ({ y: rand(0, h), h: rand(2, 10 + 40 * s) * (h / 600), dx: rand(-1, 1) * (8 + 50 * s) }));
	}

	/** Slips a few horizontal strips of the schematic sideways, drawn over the frame the map just drew. */
	#tear(): void {
		const ctx = this.#canvas.getContext("2d")!, w = this.#canvas.width;
		ctx.save();
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		for (const s of this.#slices) {
			const y = Math.round(s.y), h = Math.max(1, Math.round(s.h));
			ctx.drawImage(this.#canvas, 0, y, w, h, Math.round(s.dx), y, w, h);
		}
		ctx.restore();
	}
}
