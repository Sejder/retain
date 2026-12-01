import { type CardStore, type LiveCard, localDate } from "./store";

/** Graded cards falling due within this window come back in the same session. */
export const LEARN_AHEAD_MS = 20 * 60_000;
/** A card shown ahead of its step never comes back sooner than this after it was answered. */
export const MIN_GAP_MS = 60_000;

export interface CardFilter {
	/** Deck path; includes subdecks. */
	deck?: string;
	/** Restrict to one note. */
	path?: string;
}

export function inDeck(deck: string, prefix: string): boolean {
	return deck === prefix || deck.startsWith(prefix + "/");
}

export function matches(c: LiveCard, f: CardFilter): boolean {
	if (f.path !== undefined && c.path !== f.path) return false;
	if (f.deck !== undefined && !inDeck(c.deck, f.deck)) return false;
	return true;
}

function byNoteOrder(a: LiveCard, b: LiveCard): number {
	return a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1;
}

/** New cards allowed today, respecting each card's own deck limit. In note order. */
function newCardsToday(cards: LiveCard[], store: CardStore, limit: number, today: string): LiveCard[] {
	const left = new Map<string, number>();
	const out: LiveCard[] = [];
	for (const c of cards.filter((c) => store.isNew(c.id)).sort(byNoteOrder)) {
		const n = left.get(c.deck) ?? Math.max(0, limit - store.newCountToday(c.deck, today));
		if (n <= 0) continue;
		left.set(c.deck, n - 1);
		out.push(c);
	}
	return out;
}

/** Shuffles in place (Fisher-Yates) and returns the array. `rng` returns values in [0, 1), like Math.random. */
function shuffle<T>(xs: T[], rng: () => number): T[] {
	for (let i = xs.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[xs[i], xs[j]] = [xs[j], xs[i]];
	}
	return xs;
}

/**
 * Due cards on a learning step (by due time), then other due cards, oldest due day first and shuffled
 * within each day, then today's new cards in note order. Shuffling within a day keeps cards learned
 * together from always coming back in the same sequence, where one card's answer could cue the next.
 * Learning steps are minutes long, so those cards keep their exact order.
 */
export function buildReviewQueue(
	store: CardStore,
	filter: CardFilter,
	now: Date,
	newLimit: number,
	today: string,
	rng = Math.random,
): string[] {
	const cards = [...store.live.values()].filter((c) => matches(c, filter));
	const learning: { id: string; due: number }[] = [];
	const byDay = new Map<string, string[]>();
	for (const c of cards) {
		const d = store.due(c.id);
		if (d === null || d > now) continue;
		if (store.inLearning(c.id)) {
			learning.push({ id: c.id, due: d.getTime() });
			continue;
		}
		const day = localDate(d);
		const ids = byDay.get(day);
		if (ids) ids.push(c.id);
		else byDay.set(day, [c.id]);
	}
	const due = [
		...learning.sort((a, b) => a.due - b.due).map((l) => l.id),
		...[...byDay.keys()].sort().flatMap((day) => shuffle(byDay.get(day)!, rng)),
	];
	const fresh = newCardsToday(cards, store, newLimit, today);
	return [...due, ...fresh.map((c) => c.id)];
}

/** Every matching card, shuffled, regardless of schedule. */
export function buildCramQueue(store: CardStore, filter: CardFilter, rng = Math.random): string[] {
	return shuffle(
		[...store.live.values()].filter((c) => matches(c, filter)).map((c) => c.id),
		rng,
	);
}

export interface DeckNode {
	name: string;
	/** Full deck path, "" for the root. */
	path: string;
	due: number;
	new: number;
	total: number;
	children: DeckNode[];
}

/** Deck tree with due / new-today / total counts, summed up through parents. */
export function deckTree(store: CardStore, now: Date, newLimit: number, today: string): DeckNode {
	const root: DeckNode = { name: "All decks", path: "", due: 0, new: 0, total: 0, children: [] };
	const nodeFor = (deck: string): DeckNode[] => {
		const chain = [root];
		let node = root;
		const parts = deck.split("/");
		for (let i = 0; i < parts.length; i++) {
			const path = parts.slice(0, i + 1).join("/");
			let child = node.children.find((c) => c.path === path);
			if (!child) {
				child = { name: parts[i], path, due: 0, new: 0, total: 0, children: [] };
				node.children.push(child);
				node.children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
			}
			node = child;
			chain.push(node);
		}
		return chain;
	};

	const cards = [...store.live.values()];
	const freshIds = new Set(newCardsToday(cards, store, newLimit, today).map((c) => c.id));
	for (const c of cards) {
		const d = store.due(c.id);
		for (const n of nodeFor(c.deck)) {
			n.total++;
			if (d !== null && d <= now) n.due++;
			if (freshIds.has(c.id)) n.new++;
		}
	}
	return root;
}

/** A card on a learning step: when it's due and when it was last answered (epoch ms). */
interface Waiting {
	id: string;
	due: number;
	answered: number;
}

/** Card order for one review sitting, including short-term relearning and undo. */
export class Session {
	private queue: string[];
	/** Cards on a learning step: when they're due and when they were last answered. */
	private learning: Waiting[] = [];

	constructor(ids: string[]) {
		this.queue = [...ids];
	}

	get remaining(): number {
		return this.queue.length + this.learning.length;
	}

	/**
	 * The next card to show, or null when nothing can be shown yet.
	 *
	 * Order: learning cards that are due, then the queue. When only cards on a learning step are left,
	 * they're shown early, in the order they were answered, so each waiting card gets a turn. Going by due
	 * time instead would let a card rated Hard (short step) jump ahead every time it's re-rated, while
	 * cards rated Good never come up. A card is never shown again within MIN_GAP_MS of answering it.
	 */
	next(now: Date): string | null {
		const t = now.getTime();
		const due = this.pickLearning((l) => l.due <= t, (a, b) => a.due - b.due);
		if (due) return due;
		if (this.queue.length) return this.queue.shift()!;
		return this.pickLearning((l) => t - l.answered >= MIN_GAP_MS, (a, b) => a.answered - b.answered);
	}

	/** When `next` will have a card again, if cards are waiting on a learning step. */
	get nextAvailable(): Date | null {
		if (!this.learning.length) return null;
		return new Date(Math.min(...this.learning.map((l) => Math.min(l.due, l.answered + MIN_GAP_MS))));
	}

	/** Shows the waiting card answered longest ago, without waiting for the minimum gap. */
	studyAhead(): string | null {
		return this.pickLearning(() => true, (a, b) => a.answered - b.answered);
	}

	/** Brings a graded card back this session if it is due again soon. */
	requeue(id: string, due: Date, now: Date): void {
		if (due.getTime() - now.getTime() <= LEARN_AHEAD_MS) {
			this.learning.push({ id, due: due.getTime(), answered: now.getTime() });
		}
	}

	private pickLearning(
		ok: (l: Waiting) => boolean,
		order: (a: Waiting, b: Waiting) => number,
	): string | null {
		const pick = this.learning.filter(ok).sort(order)[0];
		if (!pick) return null;
		this.learning.splice(this.learning.indexOf(pick), 1);
		return pick.id;
	}

	/**
	 * Adds cards that became due (or were added) since the session started, skipping ones it already holds.
	 * Reviews go ahead of new cards; new cards go to the end.
	 */
	add(ids: string[], isNew: (id: string) => boolean): number {
		const known = new Set([...this.queue, ...this.learning.map((l) => l.id)]);
		let added = 0;
		for (const id of ids) {
			if (known.has(id)) continue;
			known.add(id);
			added++;
			if (isNew(id)) {
				this.queue.push(id);
				continue;
			}
			const firstNew = this.queue.findIndex(isNew);
			this.queue.splice(firstNew < 0 ? this.queue.length : firstNew, 0, id);
		}
		return added;
	}

	/** Cram mode: missed cards go to the back. */
	pushBack(id: string): void {
		this.queue.push(id);
	}

	/** Puts a card back at the front, e.g. on undo or when leaving it unanswered. */
	putBack(id: string): void {
		this.learning = this.learning.filter((l) => l.id !== id);
		this.queue = this.queue.filter((q) => q !== id);
		this.queue.unshift(id);
	}

	/** Drops cards that no longer pass `keep`, e.g. ones deleted from their notes. */
	retain(keep: (id: string) => boolean): void {
		this.learning = this.learning.filter((l) => keep(l.id));
		this.queue = this.queue.filter(keep);
	}
}
