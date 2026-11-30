import { describe, expect, it } from "vitest";
import { Rating, State } from "ts-fsrs";
import type { ParsedCard } from "../src/parser";
import { Scheduler } from "../src/scheduler";
import { DEFAULT_SETTINGS } from "../src/settings";
import { CardStore, emptyData, hashId, LegacyFsrs, ORPHAN_DAYS, similarity } from "../src/store";

const card = (question: string, line = 0, deck = "d"): ParsedCard => ({ question, answer: "a", deck, line, endLine: line });
const sched = await Scheduler.create({ ...DEFAULT_SETTINGS, fuzz: false });
const NOW = new Date("2026-10-12T10:00:00Z");

function review(store: CardStore, id: string, rating: typeof Rating.Good | typeof Rating.Again = Rating.Good) {
	const { card: next, revlog } = sched.grade(store.getFsrs(id, NOW), NOW, rating);
	store.applyReview(id, next, revlog);
}

describe("ids", () => {
	it("hash ignores case and whitespace", () => {
		expect(hashId("What  is X?")).toBe(hashId("what is x?"));
		expect(hashId("a")).not.toBe(hashId("b"));
	});
	it("similarity is 1 for equal, low for unrelated", () => {
		expect(similarity("Hello", "hello")).toBe(1);
		expect(similarity("What is entropy?", "What is the entropy?")).toBeGreaterThan(0.75);
		expect(similarity("What is entropy?", "Define overfitting")).toBeLessThan(0.4);
	});
});

describe("CardStore", () => {
	it("gives duplicate questions in a note distinct ids", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q", 0), card("Q", 1)]);
		expect(s.live.size).toBe(2);
	});

	it("gives the same question in two notes distinct ids", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		s.reconcileFile("b.md", [card("Q")]);
		expect(s.live.size).toBe(2);
	});

	it("keeps state when a question is lightly edited", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("What is the entropy of a pure set?"), card("Other")]);
		const id = hashId("What is the entropy of a pure set?");
		review(s, id);
		s.reconcileFile("a.md", [card("What is the entropy of a pure set??"), card("Other")]);
		const newId = hashId("What is the entropy of a pure set??");
		expect(s.isNew(newId)).toBe(false);
		expect(s.data.cards[id]).toBeUndefined();
		expect(s.data.log.every((e) => e.id === newId)).toBe(true);
	});

	it("orphans a rewritten card instead of matching it", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("What is entropy?")]);
		review(s, hashId("What is entropy?"));
		s.reconcileFile("a.md", [card("Define overfitting")]);
		expect(s.data.cards[hashId("What is entropy?")].orphanedAt).toBeDefined();
		expect(s.isNew(hashId("Define overfitting"))).toBe(true);
	});

	it("keeps state when a card moves to another note (either scan order)", () => {
		for (const order of ["source-first", "target-first"]) {
			const s = new CardStore(emptyData());
			s.reconcileFile("a.md", [card("Moving card")]);
			s.reconcileFile("b.md", [card("Stays")]);
			review(s, hashId("Moving card"));
			if (order === "source-first") {
				s.reconcileFile("a.md", []);
				s.reconcileFile("b.md", [card("Stays"), card("Moving card", 1)]);
			} else {
				s.reconcileFile("b.md", [card("Stays"), card("Moving card", 1)]);
				s.reconcileFile("a.md", []);
			}
			const live = [...s.live.values()].find((c) => c.question === "Moving card")!;
			expect(live.path).toBe("b.md");
			expect(s.isNew(live.id)).toBe(false);
			expect(s.data.cards[live.id].orphanedAt).toBeUndefined();
			expect(Object.keys(s.data.cards)).toHaveLength(1);
		}
	});

	it("follows file renames", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		review(s, hashId("Q"));
		s.renameFile("a.md", "b.md");
		expect(s.data.cards[hashId("Q")].path).toBe("b.md");
		expect(s.live.get(hashId("Q"))!.path).toBe("b.md");
		expect(s.hasFile("b.md")).toBe(true);
	});

	it("prunes orphans after the grace period but keeps the log", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		review(s, hashId("Q"));
		s.removeFile("a.md", NOW);
		expect(s.pruneOrphans(new Date(NOW.getTime() + (ORPHAN_DAYS - 1) * 86_400_000))).toBe(0);
		expect(s.pruneOrphans(new Date(NOW.getTime() + (ORPHAN_DAYS + 1) * 86_400_000))).toBe(1);
		expect(s.data.log).toHaveLength(1);
	});

	it("restores a snapshot exactly (undo)", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		const id = hashId("Q");
		const snap = s.snapshot(id);
		review(s, id);
		s.bumpNew("d", "2026-10-12");
		s.restore(snap);
		expect(s.isNew(id)).toBe(true);
		expect(s.data.log).toHaveLength(0);
		expect(s.newCountToday("d", "2026-10-12")).toBe(0);
	});

	it("round-trips FSRS cards through JSON", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		review(s, hashId("Q"));
		const copy = new CardStore(JSON.parse(JSON.stringify(s.data)));
		const c = copy.getFsrs(hashId("Q"));
		expect(c.dueAt).toBeInstanceOf(Date);
		expect(c.state).not.toBe(State.New);
		expect(c).toEqual(s.getFsrs(hashId("Q")));
		expect(copy.getFsrs("unknown").state).toBe(State.New);
	});
});

describe("scheduler", () => {
	it("takes new cards through learning steps on Good", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		const p = sched.preview(s.getFsrs(hashId("Q"), NOW), NOW);
		expect([p[Rating.Again], p[Rating.Hard], p[Rating.Good]]).toEqual(["1m", "6m", "10m"]);
	});
});

describe("FSRS-6 to FSRS-7 migration", () => {
	/** Rewrites a card's stored state the way Retain 0.2.3 (ts-fsrs 5) stored it. */
	function toLegacy(s: CardStore, id: string): LegacyFsrs {
		const c = s.getFsrs(id);
		const legacy: LegacyFsrs = {
			due: c.dueAt.toISOString(),
			stability: 99,
			difficulty: 9,
			scheduled_days: c.scheduledDays,
			learning_steps: c.learningStep,
			reps: c.reps,
			lapses: c.lapses,
			state: c.state,
			last_review: c.lastReviewAt?.toISOString(),
		};
		s.data.cards[id].fsrs = legacy;
		return legacy;
	}

	it("rebuilds memory from the log and keeps the schedule", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q"), card("R", 1)]);
		const id = hashId("Q");
		let c = s.getFsrs(id, NOW);
		for (const [days, rating] of [[0, Rating.Good], [3, Rating.Again], [3.01, Rating.Good], [10, Rating.Easy]] as const) {
			const when = new Date(NOW.getTime() + days * 86_400_000);
			const r = sched.grade(c, when, rating);
			s.applyReview(id, r.card, r.revlog);
			c = r.card;
		}
		toLegacy(s, id);
		s.data.cards[hashId("R")] = { ...s.data.cards[id], fsrs: { due: NOW.toISOString(), stability: 0, difficulty: 0, scheduled_days: 0, reps: 0, lapses: 0, state: State.New } };
		expect(s.hasLegacy()).toBe(true);

		expect(s.migrateLegacy((h) => sched.replay(h))).toEqual({ migrated: 2, fallback: 0 });
		expect(s.hasLegacy()).toBe(false);
		expect(s.getFsrs(id)).toEqual(c);
		expect(s.isNew(hashId("R"))).toBe(true);
		expect(s.getFsrs(hashId("R")).stability).toBe(0);
	});

	it("ignores older log entries from an earlier card with the same id", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		const id = hashId("Q");
		s.data.log.push({ id, rating: Rating.Again, state: State.New, review: "2025-01-01T00:00:00Z", due: "2025-01-01T00:00:00Z", scheduledDays: 0 });
		review(s, id);
		const live = s.getFsrs(id);
		toLegacy(s, id);
		s.migrateLegacy((h) => sched.replay(h));
		expect(s.getFsrs(id)).toEqual(live);
	});

	it("keeps old memory when the log is incomplete", () => {
		const s = new CardStore(emptyData());
		s.reconcileFile("a.md", [card("Q")]);
		const id = hashId("Q");
		review(s, id);
		const due = s.due(id);
		toLegacy(s, id);
		s.data.log = [];
		expect(s.migrateLegacy((h) => sched.replay(h))).toEqual({ migrated: 1, fallback: 1 });
		const c = s.getFsrs(id);
		expect([c.stability, c.stabilityFast, c.difficulty]).toEqual([99, 99, 9]);
		expect(s.due(id)).toEqual(due);
	});
});
