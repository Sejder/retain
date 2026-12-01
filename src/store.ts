import { Rating, State } from "ts-fsrs";
import type { ParsedCard } from "./parser";
import type { FsrsCard, FsrsRevlog, MemoryState, PastReview } from "./scheduler";
import { DEFAULT_SETTINGS, RetainSettings, sanitizeSettings } from "./settings";

/** FSRS-7 card with dates as ISO strings, as kept in data.json. The card id is the key it's stored under. */
export type StoredFsrs = Omit<FsrsCard, "cardId" | "dueAt" | "lastReviewAt"> & { dueAt: string; lastReviewAt: string | null };

/** FSRS-6 card as written by Retain 0.2.3 and earlier (ts-fsrs 5). */
export interface LegacyFsrs {
	due: string;
	stability: number;
	difficulty: number;
	scheduled_days: number;
	learning_steps?: number;
	reps: number;
	lapses: number;
	state: State;
	last_review?: string;
}

export interface StoredCard {
	fsrs: StoredFsrs | LegacyFsrs;
	path: string;
	question: string;
	deck: string;
	/** Set when the card disappeared from its note; pruned after ORPHAN_DAYS. */
	orphanedAt?: string;
}

export interface LogEntry {
	id: string;
	rating: Rating;
	/** Card state before this review. */
	state: State;
	review: string;
	due: string;
	scheduledDays: number;
}

export interface RetainData {
	settings: RetainSettings;
	cards: Record<string, StoredCard>;
	log: LogEntry[];
	/** New cards introduced today, per deck. Resets when the local date changes. */
	newToday: { date: string; count: Record<string, number> };
}

/** A card currently present in the vault. */
export interface LiveCard extends ParsedCard {
	id: string;
	path: string;
}

export interface Snapshot {
	id: string;
	stored?: StoredCard;
	/** The log entry the graded review added, removed again on undo. */
	logEntry?: LogEntry;
	newToday: RetainData["newToday"];
}

export const ORPHAN_DAYS = 30;
const FUZZY_THRESHOLD = 0.75;
export const DAY_MS = 86_400_000;

export function emptyData(): RetainData {
	return { settings: { ...DEFAULT_SETTINGS }, cards: {}, log: [], newToday: { date: "", count: {} } };
}

/** Fills in anything missing from older or hand-edited data.json files. */
export function normalizeData(raw: unknown): RetainData {
	const d = (raw ?? {}) as Partial<RetainData>;
	return {
		settings: sanitizeSettings(d.settings),
		cards: d.cards ?? {},
		log: d.log ?? [],
		newToday: d.newToday ?? { date: "", count: {} },
	};
}

export function localDate(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function normalize(q: string): string {
	return q.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Short FNV-1a hash of the normalized question. */
export function hashId(text: string): string {
	let h = 0x811c9dc5;
	const s = normalize(text);
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36).padStart(7, "0");
}

function bigrams(s: string): Map<string, number> {
	const m = new Map<string, number>();
	const t = normalize(s);
	for (let i = 0; i < t.length - 1; i++) {
		const b = t.slice(i, i + 2);
		m.set(b, (m.get(b) ?? 0) + 1);
	}
	return m;
}

/** Dice coefficient on character bigrams, 0–1. */
export function similarity(a: string, b: string): number {
	if (normalize(a) === normalize(b)) return 1;
	const A = bigrams(a);
	const B = bigrams(b);
	let total = 0;
	let overlap = 0;
	for (const n of A.values()) total += n;
	for (const n of B.values()) total += n;
	for (const [k, n] of A) overlap += Math.min(n, B.get(k) ?? 0);
	return total === 0 ? 0 : (2 * overlap) / total;
}

export function emptyCard(id: string, now: Date): FsrsCard {
	return {
		cardId: id,
		stability: 0,
		stabilityFast: 0,
		difficulty: 0,
		state: State.New,
		scheduleStatus: "new",
		dueAt: now,
		lastReviewAt: null,
		reps: 0,
		lapses: 0,
		scheduledDays: 0,
		learningStep: 0,
	};
}

export function isLegacy(s: StoredFsrs | LegacyFsrs): s is LegacyFsrs {
	return !("dueAt" in s);
}

export function serializeCard(c: FsrsCard): StoredFsrs {
	const { cardId: _, dueAt, lastReviewAt, ...rest } = c;
	return { ...rest, dueAt: dueAt.toISOString(), lastReviewAt: lastReviewAt?.toISOString() ?? null };
}

export function deserializeCard(id: string, s: StoredFsrs): FsrsCard {
	return {
		// Spread over an empty card so fields missing from older or hand-edited data get defaults.
		...emptyCard(id, new Date(s.dueAt)),
		...s,
		cardId: id,
		dueAt: new Date(s.dueAt),
		lastReviewAt: s.lastReviewAt ? new Date(s.lastReviewAt) : null,
	};
}

/**
 * Converts an FSRS-6 card to FSRS-7. Schedule fields carry over as they are, so due dates don't move;
 * memory is rebuilt by replaying the card's reviews, since FSRS-6 memory isn't valid FSRS-7 memory.
 * `history` is the card's logged reviews, oldest first. `replayed` is false when it was too short to replay.
 */
export function convertLegacy(
	old: LegacyFsrs,
	history: PastReview[],
	replay: (h: PastReview[]) => MemoryState,
): { fsrs: StoredFsrs; replayed: boolean } {
	const status = old.state === State.New ? "new" : old.state === State.Review ? "review" : "learning";
	let memory: MemoryState = { stability: 0, stabilityFast: 0, difficulty: 0 };
	// Every review counts towards reps, so the last `reps` log entries are this card's history.
	// Older entries can belong to an earlier card that had the same id.
	const complete = old.reps > 0 && history.length >= old.reps;
	if (complete) memory = replay(history.slice(-old.reps));
	else if (old.state !== State.New) {
		// History is incomplete (e.g. a hand-edited data file): keep the old memory rather than lose it.
		memory = { stability: old.stability, stabilityFast: old.stability, difficulty: old.difficulty };
	}
	return {
		fsrs: {
			...memory,
			state: old.state,
			scheduleStatus: status,
			dueAt: old.due,
			lastReviewAt: old.last_review ?? null,
			reps: old.reps,
			lapses: old.lapses,
			scheduledDays: old.scheduled_days,
			learningStep: old.learning_steps ?? 0,
		},
		replayed: complete || old.state === State.New,
	};
}

/** When a card was last reviewed, for picking the newer of two copies. */
function lastReviewed(c: StoredCard): number {
	const t = isLegacy(c.fsrs) ? c.fsrs.last_review : c.fsrs.lastReviewAt;
	return t ? new Date(t).getTime() : 0;
}

/**
 * Merges a copy of data.json changed elsewhere (e.g. synced from another device) into `local`, in place.
 * Per card the more recently reviewed copy wins; the logs are combined; settings come from `remote`.
 * Local log entries keep their identity, so undo still finds them.
 */
export function mergeData(local: RetainData, remote: RetainData): void {
	for (const [id, r] of Object.entries(remote.cards)) {
		const l = local.cards[id];
		if (!l || lastReviewed(r) > lastReviewed(l)) local.cards[id] = r;
	}
	const key = (e: LogEntry) => `${e.id}|${e.review}`;
	const have = new Set(local.log.map(key));
	const added = remote.log.filter((e) => !have.has(key(e)));
	if (added.length) {
		local.log.push(...added);
		local.log.sort((a, b) => (a.review < b.review ? -1 : a.review > b.review ? 1 : 0));
	}
	const ln = local.newToday;
	const rn = remote.newToday;
	if (rn.date > ln.date) local.newToday = rn;
	else if (rn.date === ln.date) {
		for (const [deck, n] of Object.entries(rn.count)) ln.count[deck] = Math.max(ln.count[deck] ?? 0, n);
	}
	local.settings = remote.settings;
}

/**
 * Owns data.json state plus the in-memory index of cards present in the vault.
 * Review state is keyed by a hash of the question, so notes never contain metadata.
 */
export class CardStore {
	readonly live = new Map<string, LiveCard>();
	private byFile = new Map<string, string[]>();

	constructor(public data: RetainData) {}

	/**
	 * Updates the index for one note and carries review state over edits, moves and renames.
	 * `edited` names a card just rewritten through the editor, so its history follows the new text
	 * whatever else matches it.
	 */
	reconcileFile(path: string, parsed: ParsedCard[], now = new Date(), edited?: { from: string; question: string }): void {
		this.clearLive(path);
		const { cards: stored } = this.data;

		const seen = new Map<string, number>();
		const pathHash = hashId(path);
		const cards: LiveCard[] = parsed.map((p) => {
			const base = hashId(p.question);
			const n = (seen.get(base) ?? 0) + 1;
			seen.set(base, n);
			const plain = n > 1 ? `${base}-${n}` : base;
			// The same question in another note gets an id suffixed with this note's path. Which note keeps
			// the plain id follows the stored history, not scan order, so states never swap between notes.
			const suffixed = `${plain}-${pathHash}`;
			const ownedElsewhere = this.live.has(plain) || (stored[plain] !== undefined && stored[plain].path !== path);
			const id = stored[suffixed]?.path === path || ownedElsewhere ? suffixed : plain;
			return { ...p, id, path };
		});
		const ids = new Set(cards.map((c) => c.id));

		if (edited && stored[edited.from]) {
			const c = cards.find((c) => c.question === edited.question);
			if (c && c.id !== edited.from && (!stored[c.id] || stored[c.id].orphanedAt)) {
				// The new text may match a card deleted earlier; the edited card's own history wins.
				if (stored[c.id]) this.discard(c.id);
				this.moveState(edited.from, c.id);
			}
		}

		const vanished = Object.keys(stored).filter(
			(id) => stored[id].path === path && !ids.has(id) && !this.live.has(id),
		);
		let fresh = cards.filter((c) => !stored[c.id]);

		// A card moved here from another note may have been orphaned there under a different id.
		for (const c of fresh) {
			const orphan = Object.keys(stored).find(
				(id) => stored[id].orphanedAt && !ids.has(id) && normalize(stored[id].question) === normalize(c.question),
			);
			if (orphan) this.moveState(orphan, c.id);
		}
		fresh = fresh.filter((c) => !stored[c.id]);

		// Edited questions: pair vanished cards with new ones by similarity, best matches first.
		const pairs: { from: string; to: string; score: number }[] = [];
		for (const v of vanished) {
			for (const f of fresh) {
				const score = similarity(stored[v].question, f.question);
				if (score >= FUZZY_THRESHOLD) pairs.push({ from: v, to: f.id, score });
			}
		}
		pairs.sort((a, b) => b.score - a.score);
		const usedFrom = new Set<string>();
		const usedTo = new Set<string>();
		for (const p of pairs) {
			if (usedFrom.has(p.from) || usedTo.has(p.to)) continue;
			this.moveState(p.from, p.to);
			usedFrom.add(p.from);
			usedTo.add(p.to);
		}

		for (const v of vanished) {
			if (usedFrom.has(v) || !stored[v]) continue;
			// Moved to a note that was scanned earlier under a suffixed id.
			const moved = [...this.live.values()].find(
				(c) => !stored[c.id] && normalize(c.question) === normalize(stored[v].question),
			);
			if (moved) this.moveState(v, moved.id);
			else stored[v].orphanedAt ??= now.toISOString();
		}

		for (const c of cards) {
			const s = stored[c.id];
			if (s) {
				s.path = path;
				s.question = c.question;
				s.deck = c.deck;
				delete s.orphanedAt;
			}
			this.live.set(c.id, c);
		}
		this.byFile.set(path, cards.map((c) => c.id));
	}

	removeFile(path: string, now = new Date()): void {
		this.clearLive(path);
		for (const s of Object.values(this.data.cards)) {
			if (s.path === path) s.orphanedAt ??= now.toISOString();
		}
	}

	renameFile(oldPath: string, newPath: string): void {
		const ids = this.byFile.get(oldPath);
		if (ids) {
			this.byFile.delete(oldPath);
			this.byFile.set(newPath, ids);
			for (const id of ids) {
				const c = this.live.get(id);
				if (c) c.path = newPath;
			}
		}
		for (const s of Object.values(this.data.cards)) {
			if (s.path === oldPath) s.path = newPath;
		}
	}

	hasFile(path: string): boolean {
		return this.byFile.has(path);
	}

	/**
	 * After a full scan: marks cards no note contains anymore (deleted or untagged while Obsidian was
	 * closed) as orphaned, then deletes review state for cards orphaned longer than `days`.
	 * Review log entries are kept for stats.
	 */
	pruneOrphans(now = new Date(), days = ORPHAN_DAYS): number {
		for (const [id, s] of Object.entries(this.data.cards)) {
			if (!this.live.has(id)) s.orphanedAt ??= now.toISOString();
		}
		let n = 0;
		for (const [id, s] of Object.entries(this.data.cards)) {
			if (s.orphanedAt && now.getTime() - new Date(s.orphanedAt).getTime() > days * DAY_MS) {
				delete this.data.cards[id];
				n++;
			}
		}
		return n;
	}

	/** Drops an orphan's state; its log entries stay for stats under an id nothing else will use. */
	private discard(id: string): void {
		delete this.data.cards[id];
		for (const e of this.data.log) if (e.id === id) e.id = `${id}~deleted`;
	}

	/** Moves review state (and its log) from one id to another, e.g. after editing a question. */
	moveState(from: string, to: string): void {
		const s = this.data.cards[from];
		if (!s || from === to) return;
		this.data.cards[to] = s;
		delete this.data.cards[from];
		for (const e of this.data.log) if (e.id === from) e.id = to;
	}

	/** True when some cards still have FSRS-6 state, e.g. from before 0.2.4 or synced from an older install. */
	hasLegacy(): boolean {
		return Object.values(this.data.cards).some((c) => isLegacy(c.fsrs));
	}

	/** Moves FSRS-6 cards to FSRS-7 by replaying their review log. Returns how many fell back to old memory. */
	migrateLegacy(replay: (h: PastReview[]) => MemoryState): { migrated: number; fallback: number } {
		const history = new Map<string, PastReview[]>();
		for (const e of this.data.log) {
			let h = history.get(e.id);
			if (!h) history.set(e.id, (h = []));
			if (e.rating !== Rating.Manual) h.push({ rating: e.rating, reviewTime: new Date(e.review) });
		}
		let migrated = 0;
		let fallback = 0;
		for (const [id, s] of Object.entries(this.data.cards)) {
			if (!isLegacy(s.fsrs)) continue;
			const h = (history.get(id) ?? []).sort((a, b) => a.reviewTime.getTime() - b.reviewTime.getTime());
			const r = convertLegacy(s.fsrs, h, replay);
			s.fsrs = r.fsrs;
			migrated++;
			if (!r.replayed) fallback++;
		}
		return { migrated, fallback };
	}

	getFsrs(id: string, now = new Date()): FsrsCard {
		const s = this.data.cards[id];
		return s && !isLegacy(s.fsrs) ? deserializeCard(id, s.fsrs) : emptyCard(id, now);
	}

	isNew(id: string): boolean {
		const s = this.data.cards[id];
		return !s || isLegacy(s.fsrs) || s.fsrs.state === State.New;
	}

	/** Due date for reviewed cards, null for new ones. */
	due(id: string): Date | null {
		const s = this.data.cards[id]?.fsrs;
		return !s || isLegacy(s) || s.state === State.New ? null : new Date(s.dueAt);
	}

	/** True for reviewed cards on a learning or relearning step (minute-scale due times). */
	inLearning(id: string): boolean {
		const s = this.data.cards[id]?.fsrs;
		return !!s && !isLegacy(s) && (s.state === State.Learning || s.state === State.Relearning);
	}

	/** Saves a graded card and logs the review. Returns the log entry, for undo. */
	applyReview(id: string, card: FsrsCard, log: FsrsRevlog): LogEntry {
		const c = this.live.get(id);
		const prev = this.data.cards[id];
		this.data.cards[id] = {
			fsrs: serializeCard(card),
			path: c?.path ?? prev?.path ?? "",
			question: c?.question ?? prev?.question ?? "",
			deck: c?.deck ?? prev?.deck ?? "default",
			// Graded after it was deleted from its note: still due for pruning.
			...(c ? {} : { orphanedAt: prev?.orphanedAt ?? log.reviewTime.toISOString() }),
		};
		const entry: LogEntry = {
			id,
			rating: log.rating,
			state: log.state,
			review: log.reviewTime.toISOString(),
			due: log.dueAt.toISOString(),
			scheduledDays: log.scheduledDays,
		};
		this.data.log.push(entry);
		return entry;
	}

	newCountToday(deck: string, today: string): number {
		return this.data.newToday.date === today ? (this.data.newToday.count[deck] ?? 0) : 0;
	}

	bumpNew(deck: string, today: string): void {
		if (this.data.newToday.date !== today) this.data.newToday = { date: today, count: {} };
		this.data.newToday.count[deck] = (this.data.newToday.count[deck] ?? 0) + 1;
	}

	snapshot(id: string): Snapshot {
		const s = this.data.cards[id];
		return {
			id,
			stored: s ? structuredClone(s) : undefined,
			newToday: structuredClone(this.data.newToday),
		};
	}

	restore(snap: Snapshot): void {
		if (snap.stored) this.data.cards[snap.id] = snap.stored;
		else delete this.data.cards[snap.id];
		const i = snap.logEntry ? this.data.log.lastIndexOf(snap.logEntry) : -1;
		if (i >= 0) this.data.log.splice(i, 1);
		this.data.newToday = snap.newToday;
	}

	private clearLive(path: string): void {
		for (const id of this.byFile.get(path) ?? []) this.live.delete(id);
		this.byFile.delete(path);
	}
}
