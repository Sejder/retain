import { describe, expect, it } from "vitest";
import { Rating } from "ts-fsrs";
import type { ParsedCard } from "../src/parser";
import { buildCramQueue, buildReviewQueue, deckTree, LEARN_AHEAD_MS, Session } from "../src/queue";
import { Scheduler } from "../src/scheduler";
import { DEFAULT_SETTINGS } from "../src/settings";
import { CardStore, emptyData, hashId } from "../src/store";

const sched = new Scheduler({ ...DEFAULT_SETTINGS, fuzz: false });

const NOW = new Date("2026-10-12T10:00:00Z");
const TODAY = "2026-10-12";
const card = (question: string, deck: string, line: number): ParsedCard => ({ question, answer: "a", deck, line, endLine: line });

function setup() {
	const s = new CardStore(emptyData());
	s.reconcileFile("a.md", [card("a1", "ml/w01", 0), card("a2", "ml/w01", 1), card("a3", "ml/w01", 2)]);
	s.reconcileFile("b.md", [card("b1", "ml/w02", 0), card("b2", "ml/w02", 1), card("c1", "bio", 2)]);
	return s;
}

function reviewAt(s: CardStore, q: string, when: Date) {
	const { card: next, revlog } = sched.grade(s.getFsrs(hashId(q), when), when, Rating.Good);
	s.applyReview(hashId(q), next, revlog);
	return next;
}

describe("buildReviewQueue", () => {
	it("returns due cards first, then new cards in note order, limited per deck", () => {
		const s = setup();
		const past = new Date(NOW.getTime() - 30 * 86_400_000);
		reviewAt(s, "a3", past);
		reviewAt(s, "a3", new Date(past.getTime() + 600_000));
		s.bumpNew("ml/w02", TODAY);

		const q = buildReviewQueue(s, { deck: "ml" }, NOW, 1, TODAY);
		// a3 due; one new from w01 (a1); w02 already used its one new card today.
		expect(q).toEqual([hashId("a3"), hashId("a1")]);
	});

	it("puts earlier due days first and shuffles cards within a day", () => {
		const s = setup();
		const day = 86_400_000;
		for (const [q, ago] of [["a1", 30], ["a2", 30], ["b1", 20]] as const) {
			const when = new Date(NOW.getTime() - ago * day);
			reviewAt(s, q, when);
			reviewAt(s, q, new Date(when.getTime() + 600_000));
		}
		const [a1, a2, b1] = ["a1", "a2", "b1"].map(hashId);
		const q = (rng: () => number) => buildReviewQueue(s, { deck: "ml" }, NOW, 0, TODAY, rng);
		// rng near 1 leaves the order alone; rng 0 swaps the pair. Either way b1 (due later) comes last.
		expect(q(() => 0.999)).toEqual([a1, a2, b1]);
		expect(q(() => 0)).toEqual([a2, a1, b1]);
	});

	it("puts due cards on a learning step first, by due time, ahead of shuffled reviews", () => {
		const s = setup();
		const when = new Date(NOW.getTime() - 30 * 86_400_000);
		for (const q of ["a1", "a2"]) {
			reviewAt(s, q, when);
			reviewAt(s, q, new Date(when.getTime() + 600_000));
		}
		// One Good on a new card puts it on a minutes-long learning step, due before NOW.
		reviewAt(s, "b2", new Date(NOW.getTime() - 3_600_000));
		reviewAt(s, "b1", new Date(NOW.getTime() - 7_200_000));
		expect(s.inLearning(hashId("b1"))).toBe(true);
		const q = buildReviewQueue(s, { deck: "ml" }, NOW, 0, TODAY, () => 0);
		expect(q).toEqual(["b1", "b2", "a2", "a1"].map(hashId));
	});

	it("filters by deck prefix and by note", () => {
		const s = setup();
		expect(buildReviewQueue(s, { deck: "bio" }, NOW, 20, TODAY)).toEqual([hashId("c1")]);
		expect(buildReviewQueue(s, { deck: "ml/w0" }, NOW, 20, TODAY)).toEqual([]);
		expect(buildReviewQueue(s, { path: "b.md" }, NOW, 20, TODAY)).toHaveLength(3);
	});
});

describe("buildCramQueue", () => {
	it("includes every card regardless of schedule", () => {
		const s = setup();
		reviewAt(s, "a1", NOW);
		expect(new Set(buildCramQueue(s, { deck: "ml" }))).toEqual(
			new Set(["a1", "a2", "a3", "b1", "b2"].map(hashId)),
		);
	});
});

describe("deckTree", () => {
	it("nests decks and sums counts", () => {
		const s = setup();
		const root = deckTree(s, NOW, 2, TODAY);
		expect(root.total).toBe(6);
		expect(root.new).toBe(5); // 2 + 2 + 1
		const ml = root.children.find((c) => c.name === "ml")!;
		expect(ml.children.map((c) => [c.path, c.total, c.new])).toEqual([
			["ml/w01", 3, 2],
			["ml/w02", 2, 2],
		]);
	});
});

describe("Session", () => {
	const at = (min: number) => new Date(NOW.getTime() + min * 60_000);

	it("brings soon-due cards back, due ones first, then learning ahead", () => {
		const ses = new Session(["a", "b", "c"]);
		expect(ses.next(at(0))).toBe("a");
		ses.requeue("a", at(1), at(0));
		ses.requeue("x", new Date(at(0).getTime() + LEARN_AHEAD_MS + 1), at(0)); // too far: dropped
		expect(ses.next(at(0))).toBe("b");
		expect(ses.next(at(1))).toBe("a"); // due: ahead of the queue
		expect(ses.next(at(1))).toBe("c");
		expect(ses.next(at(1))).toBeNull();
	});

	it("rotates through waiting cards instead of looping on Hard ones", () => {
		const ses = new Session(["good", "hard"]);
		ses.next(at(0));
		ses.requeue("good", at(10), at(0)); // Good: 10m step
		ses.next(at(0.1));
		ses.requeue("hard", at(6.1), at(0.1)); // Hard: 6m step
		const seen: string[] = [];
		for (let m = 1.2; m < 5; m += 0.3) {
			const id = ses.next(at(m));
			if (!id) continue;
			seen.push(id);
			ses.requeue(id, at(m + (id === "hard" ? 6 : 10)), at(m));
		}
		expect(seen.slice(0, 4)).toEqual(["good", "hard", "good", "hard"]);
	});

	it("waits at least a minute before showing a just-answered card again", () => {
		const ses = new Session(["a"]);
		ses.next(at(0));
		ses.requeue("a", at(10), at(0));
		expect(ses.next(at(0.5))).toBeNull();
		expect(ses.nextAvailable).toEqual(at(1));
		expect(ses.next(at(1))).toBe("a");
		expect(ses.nextAvailable).toBeNull();
	});

	it("a short step comes back when due, even within the gap", () => {
		const ses = new Session([]);
		ses.requeue("a", new Date(NOW.getTime() + 30_000), NOW);
		expect(ses.nextAvailable).toEqual(new Date(NOW.getTime() + 30_000));
		expect(ses.next(new Date(NOW.getTime() + 30_000))).toBe("a");
	});

	it("undo takes a waiting card out of learning instead of duplicating it", () => {
		const ses = new Session([]);
		ses.requeue("a", at(5), at(0));
		ses.putBack("a");
		expect(ses.remaining).toBe(1);
		expect(ses.next(at(0))).toBe("a");
		expect(ses.next(at(10))).toBeNull();
	});

	it("drops deleted cards", () => {
		const ses = new Session(["a", "b"]);
		ses.requeue("c", at(5), at(0));
		ses.retain((id) => id !== "a" && id !== "c");
		expect(ses.remaining).toBe(1);
		expect(ses.nextAvailable).toBeNull();
	});

	it("cram: missed cards go to the back, undo puts a card in front", () => {
		const ses = new Session(["a", "b", "c"]);
		expect(ses.next(NOW)).toBe("a");
		ses.pushBack("a"); // Again
		expect(ses.next(NOW)).toBe("b");
		ses.putBack("b"); // undo
		expect([ses.next(NOW), ses.next(NOW), ses.next(NOW), ses.next(NOW)]).toEqual(["b", "c", "a", null]);
	});

	it("studies ahead past the gap only when asked", () => {
		const ses = new Session([]);
		ses.requeue("b", at(2), at(0.2));
		ses.requeue("a", at(5), at(0.1));
		expect(ses.next(at(0.3))).toBeNull();
		expect(ses.studyAhead()).toBe("a");
		expect(ses.remaining).toBe(1);
	});

	it("adds cards that fall due mid-session, reviews before new cards", () => {
		const isNew = (id: string) => id.startsWith("n");
		const ses = new Session(["r1", "n1", "n2"]);
		expect(ses.next(NOW)).toBe("r1");
		ses.requeue("r1", new Date(NOW.getTime() + 60_000), NOW);
		// r1 is already in learning and n1 is still queued, so only r2 and n3 are new to the session.
		expect(ses.add(["r1", "r2", "n1", "n3"], isNew)).toBe(2);
		const later = new Date(NOW.getTime() + 60_000);
		expect([ses.next(NOW), ses.next(NOW), ses.next(NOW), ses.next(NOW), ses.next(later)]).toEqual([
			"r2",
			"n1",
			"n2",
			"n3",
			"r1",
		]);
		expect(ses.add([], isNew)).toBe(0);
	});

	it("puts cards back at the front for undo", () => {
		const ses = new Session(["a", "b", "c"]);
		const a = ses.next(NOW)!;
		const b = ses.next(NOW)!;
		ses.putBack(b);
		ses.putBack(a);
		expect([ses.next(NOW), ses.next(NOW), ses.next(NOW)]).toEqual(["a", "b", "c"]);
	});
});
