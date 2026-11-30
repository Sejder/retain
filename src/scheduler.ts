import { DefaultScheduler, DefaultSchedulerCard, DefaultSchedulerRevlog, Grade, Rating } from "ts-fsrs";
import { Reschedule } from "ts-fsrs/reschedule";
import type { RetainSettings } from "./settings";

export const GRADES: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];

/** FSRS-7 card state, as the scheduler works with it. */
export type FsrsCard = DefaultSchedulerCard;
export type FsrsRevlog = DefaultSchedulerRevlog;
export type MemoryState = Pick<FsrsCard, "stability" | "stabilityFast" | "difficulty">;

export interface PastReview {
	rating: Grade;
	reviewTime: Date;
}

export function formatInterval(ms: number): string {
	const min = Math.max(1, Math.round(ms / 60_000));
	if (min < 60) return `${min}m`;
	const h = min / 60;
	if (h < 24) return `${Math.round(h)}h`;
	const d = h / 24;
	if (d < 30) return `${Math.round(d)}d`;
	if (d < 365) return `${(d / 30).toFixed(1).replace(/\.0$/, "")}mo`;
	return `${(d / 365).toFixed(1).replace(/\.0$/, "")}y`;
}

/** FSRS-7 via ts-fsrs's DefaultScheduler. Create with `Scheduler.create`, since the library sets up asynchronously. */
export class Scheduler {
	private constructor(private s: DefaultScheduler) {}

	static async create(settings: RetainSettings): Promise<Scheduler> {
		return new Scheduler(
			await DefaultScheduler({
				desiredRetention: settings.retention,
				maximumInterval: settings.maxInterval,
				enableFuzz: settings.fuzz,
				// FSRS-7 would otherwise skip learning steps on new cards (Good → days instead of 10m).
				allowModelOverride: false,
			}),
		);
	}

	newCard(id: string, now: Date): FsrsCard {
		return this.s.newCard({ now, cardId: id });
	}

	grade(card: FsrsCard, now: Date, rating: Grade): { card: FsrsCard; revlog: FsrsRevlog } {
		return this.s.review({ card, grade: rating, now });
	}

	/** Next interval for each grade, e.g. { 1: "1m", 2: "6m", 3: "10m", 4: "8d" }. */
	preview(card: FsrsCard, now: Date): Record<Grade, string> {
		const out = {} as Record<Grade, string>;
		for (const { grade, card: next } of this.s.preview({ card, now })) {
			out[grade] = formatInterval(next.dueAt.getTime() - now.getTime());
		}
		return out;
	}

	/** Rebuilds FSRS-7 memory (stability, difficulty) from a card's full review history. */
	replay(history: PastReview[]): MemoryState {
		const { stability, stabilityFast, difficulty } = new Reschedule(this.s).replay({ history }).memoryState;
		return { stability, stabilityFast, difficulty };
	}
}
