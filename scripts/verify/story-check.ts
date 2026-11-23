// Whether the crew's logs tell one story: ids, order, gating, the cast and the places they name, and the ending's claims.
import bore from "../../src/features/game/shared/content/bore.ts";
import ending from "../../src/features/game/shared/content/ending.ts";
import intro from "../../src/features/game/shared/content/intro.ts";
import surface from "../../src/features/game/shared/content/surface.ts";
import underworks from "../../src/features/game/shared/content/underworks.ts";
import { BRIEFING, CREW_TOTAL, FINAL_LOG, FINAL_SITE, type Log, type RegionId, REGIONS, type RegionText, STORY_TOTAL, type StoryLog } from "../../src/features/game/shared/story.ts";

export const TEXT: Record<RegionId, RegionText> = { surface, underworks, bore };

/** Every story log in reading order, each with the region it belongs to. */
export const storyLogs = (): (StoryLog & { region: RegionId })[] => REGIONS.flatMap((r) => TEXT[r.id].story.map((l) => ({ ...l, region: r.id })));

/** Every crew log, each with the region it belongs to. */
export const crewLogs = (): (Log & { region: RegionId })[] => REGIONS.flatMap((r) => TEXT[r.id].crew.map((l) => ({ ...l, region: r.id })));

const NOT_NAMES = new Set(["Contractor", "Nobody", "Someone", "Cyberdime", "Everyone", "Mum"]);
const person = (author: string): boolean => /^[A-Z][a-z]*\.?( [A-Z][a-z-]+)*,/.test(author) || /^(Dr |[A-Z]\. )/.test(author) || /^[A-Z][a-z]+, /.test(author);

/** Problems that break the story, and notes a reader should look at; both empty when it holds together. */
export function storyProblems(): { problems: string[]; notes: string[] } {
	const problems: string[] = [], notes: string[] = [];
	const story = storyLogs(), crew = crewLogs();

	const expected = Array.from({ length: STORY_TOTAL }, (_, i) => `S${String(i + 1).padStart(2, "0")}`);
	if (story.map((l) => l.id).join() !== expected.join()) problems.push(`Story ids should run ${expected[0]}…${expected.at(-1)} in order; they are ${story.map((l) => l.id).join(" ")}.`);
	if (crew.length !== CREW_TOTAL) problems.push(`There are ${crew.length} crew logs; the archive counts ${CREW_TOTAL}.`);
	const ids = [...story, ...crew].map((l) => l.id);
	for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) problems.push(`Log id ${id} is used twice.`);
	for (const r of REGIONS) {
		const tag = r.id[0]!.toUpperCase();
		for (const l of TEXT[r.id].crew) if (!new RegExp(`^C-${tag}\\d{2}$`).test(l.id)) problems.push(`Crew log ${l.id} sits in ${r.name} but isn't numbered C-${tag}nn.`);
	}
	if (story.at(-1)?.id !== FINAL_LOG) problems.push(`The ending checks for ${FINAL_LOG}, but the last story log is ${story.at(-1)?.id}.`);
	if (story.at(-1)?.from !== FINAL_SITE) problems.push(`The last story log should turn up on site ${FINAL_SITE}, the Bore floor; it turns up from site ${story.at(-1)?.from}.`);

	for (const [i, r] of REGIONS.entries()) {
		const last = REGIONS[i + 1] === undefined ? FINAL_SITE : REGIONS[i + 1]!.first - 1, logs = TEXT[r.id].story;
		logs.forEach((l, k) => {
			if (l.from < r.first || l.from > last) problems.push(`${l.id} turns up from site ${l.from}, outside ${r.name} (sites ${r.first}–${last}).`);
			if (k > 0 && l.from < logs[k - 1]!.from) problems.push(`${l.id} turns up before ${logs[k - 1]!.id}, which comes earlier in the story.`);
			const roomLeft = last - Math.max(l.from, r.first + k) + 1;
			if (roomLeft < logs.length - k) problems.push(`${r.name} has too few sites left after ${l.id} for the ${logs.length - k - 1} story logs that follow it: one is placed per site.`);
		});
		const spare = last - r.first + 1 - logs.length;
		notes.push(`${r.name}: ${logs.length} story logs over ${last - r.first + 1} sites, so a player can miss ${spare} story terminal${spare === 1 ? "" : "s"} there and still read them all; the last, ${logs.at(-1)?.id}, only on site${logs.at(-1)!.from === last ? "" : "s"} ${logs.at(-1)!.from === last ? last : `${logs.at(-1)!.from}–${last}`}.`);
		const sites = last - r.first + 1;
		if (TEXT[r.id].crew.length > sites) notes.push(`${r.name}: ${TEXT[r.id].crew.length} crew logs but at most ${sites} crew terminals a run${r.id === "bore" ? " before the deep sectors" : ""}, so collecting them all takes more than one contract.`);
	}

	const days = story.flatMap((l) => [...`${l.title} ${l.lines.join(" ")}`.matchAll(/\bday (\d+)/gi)].map((m) => ({ id: l.id, day: Number(m[1]) })));
	days.forEach((d, i) => {
		if (i > 0 && d.day < days[i - 1]!.day) problems.push(`${d.id} is dated day ${d.day}, before ${days[i - 1]!.id}'s day ${days[i - 1]!.day}.`);
	});

	const authors = [...story, ...crew].map((l) => l.author);
	const signs = (name: string): boolean => authors.some((a) => new RegExp(`\\b${name}\\b`).test(a.split(",")[0]!));
	const cast = new Map<string, Set<string>>();
	for (const l of [...story, ...crew]) {
		if (!person(l.author)) continue;
		const name = l.author.split(",")[0]!.trim();
		if (!cast.has(name)) cast.set(name, new Set());
		cast.get(name)!.add(l.author.split(",").slice(1).join(",").trim());
	}
	for (const [name, roles] of cast) if (roles.size > 1) notes.push(`${name} signs with ${roles.size} roles: ${[...roles].join(" / ")}.`);
	for (const name of cast.keys()) if (!story.some((l) => l.author.startsWith(`${name},`))) notes.push(`${name} writes only crew logs, never a story log.`);
	const named = /voices go out on every band: ([^.]+)\./.exec(ending.broadcast.join(" "))?.[1] ?? "";
	for (const name of named.replace(/\beven\b/g, "").split(/,|\band\b/).map((s) => s.trim()).filter(Boolean)) {
		if (!signs(name)) problems.push(`The broadcast ending names ${name}, who never signs a log.`);
	}
	const lines = [...story, ...crew].map((l) => l.lines.join(" ")).join(" ");
	for (const word of new Set([...lines.matchAll(/\b([A-Z][a-z]{2,})\b(?= (?:laughed|went|said|keeps|can|asked|has|is|was)\b|'s beacon)/g)].map((m) => m[1]!))) {
		if (!signs(word) && !NOT_NAMES.has(word)) problems.push(`The logs speak of ${word}, who never signs one.`);
	}

	for (const l of crew) {
		const title = l.title.toLowerCase();
		for (const r of REGIONS) {
			if (r.id === l.region) continue;
			for (const site of r.sites) if (site.toLowerCase().includes(title) || title.includes(site.toLowerCase())) problems.push(`Crew log ${l.id} "${l.title}" sits in ${l.region} but names ${site}, a site in ${r.name}.`);
		}
	}

	const introText = intro.lines.map((l) => l.text).join(" ") + intro.cards.map((c) => `${c.title} ${c.sub}`).join(" ");
	if (!/Cyberdime/i.test(introText)) problems.push("The intro never names Cyberdime, whose contract the story turns on.");
	if (!story.some((l) => /SOS/.test(l.lines.join(" ")))) problems.push("The intro plays the crew's SOS, but no story log sends it.");
	if (!/canister/i.test(BRIEFING.lines.join(" "))) problems.push("Orientation's briefing should set up the sample canisters the ending turns on.");
	if (!/canister/i.test(TEXT.bore.story.map((l) => l.lines.join(" ")).join(" "))) problems.push("No story log in the Bore explains the canisters before the ending asks about them.");
	if (!/broadcast/i.test(story.at(-1)!.lines.join(" "))) problems.push(`${FINAL_LOG}, the log that makes BROADCAST land, never mentions broadcasting.`);
	return { problems, notes };
}
