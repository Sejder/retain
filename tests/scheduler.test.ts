import { describe, expect, it } from "vitest";
import { DefaultScheduler, Grade } from "ts-fsrs";
import { formatInterval, formatWait, FsrsCard, GRADES, Scheduler } from "../src/scheduler";
import { DEFAULT_SETTINGS, RetainSettings } from "../src/settings";

// Deterministic RNG so failures reproduce.
function rng(seed: number) {
	return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("Scheduler", () => {
	const variants: Partial<RetainSettings>[] = [
		{},
		{ fuzz: false },
		{ retention: 0.8, maxInterval: 30 },
		{ retention: 0.97, fuzz: true },
	];

	it.each(variants)("matches ts-fsrs's DefaultScheduler (%o)", async (v) => {
		const settings = { ...DEFAULT_SETTINGS, ...v };
		const ours = new Scheduler(settings);
		const theirs = await DefaultScheduler({
			desiredRetention: settings.retention,
			maximumInterval: settings.maxInterval,
			enableFuzz: settings.fuzz,
			allowModelOverride: false,
		});
		const rand = rng(7);
		for (let n = 0; n < 40; n++) {
			let now = new Date(Date.UTC(2026, 0, 1) + Math.floor(rand() * 1e9));
			let a: FsrsCard = ours.newCard(`card-${n}`, now);
			let b = theirs.newCard({ now, cardId: `card-${n}` });
			expect(a).toEqual(b);
			for (let r = 0; r < 12; r++) {
				const grade = GRADES[Math.floor(rand() * 4)] as Grade;
				const x = ours.grade(a, now, grade);
				const y = theirs.review({ card: b, grade, now });
				expect(x).toEqual(y);
				[a, b] = [x.card, y.card];
				// Review sometimes early, sometimes on time, sometimes late.
				const gap = a.dueAt.getTime() - now.getTime();
				now = new Date(now.getTime() + gap * (0.3 + rand() * 1.5) + 60_000);
			}
		}
	});

	it("formats intervals", () => {
		const min = 60_000;
		expect([1, 59, 60, 23 * 60, 24 * 60, 45 * 1440, 400 * 1440].map((m) => formatInterval(m * min))).toEqual([
			"1m",
			"59m",
			"1h",
			"23h",
			"1d",
			"1.5mo",
			"1.1y",
		]);
		expect(formatInterval(0)).toBe("1m");
		expect([0, 1000, 45_500, 60_000, 61_000].map(formatWait)).toEqual(["1 second", "1 second", "46 seconds", "1 minute", "2 minutes"]);
	});
});
