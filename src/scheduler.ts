import {
	dateChrono,
	defaultLearningSteps,
	defaultRelearningSteps,
	defineScheduler,
	Grade,
	Rating,
	schedulerDesiredRetentionMiddleware,
	schedulerFuzzingMiddleware,
	schedulerLearningStepsMiddleware,
	schedulerMaximumIntervalMiddleware,
	schedulerMonotonicIntervalMiddleware,
	schedulerScheduledDaysMiddleware,
	schedulerStatsMiddleware,
} from "ts-fsrs";
import { FSRS7Model, migrateFSRS7Parameters } from "ts-fsrs/models/fsrs-7";
import { Reschedule } from "ts-fsrs/reschedule";
import type { RetainSettings } from "./settings";

export const GRADES: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];

/**
 * ts-fsrs's DefaultScheduler with FSRS-7, built directly: DefaultScheduler loads every FSRS version
 * through dynamic imports, which the bundle would otherwise have to carry. Same model and middleware
 * in the same order; tests/scheduler.test.ts checks the results match DefaultScheduler.
 */
const definition = defineScheduler({ model: FSRS7Model, chrono: dateChrono }).use(
	schedulerDesiredRetentionMiddleware,
	schedulerFuzzingMiddleware,
	schedulerStatsMiddleware,
	schedulerScheduledDaysMiddleware,
	schedulerLearningStepsMiddleware,
	schedulerMaximumIntervalMiddleware,
	schedulerMonotonicIntervalMiddleware,
);
type Core = ReturnType<typeof definition.create>;

/** FSRS-7 card state, as the scheduler works with it. */
export type FsrsCard = ReturnType<Core["newCard"]>;
export type FsrsRevlog = ReturnType<Core["review"]>["revlog"];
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

/** A short wait for the "Next card in …" screen, e.g. "45 seconds". */
export function formatWait(ms: number): string {
	const s = Math.max(1, Math.ceil(ms / 1000));
	if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
	const min = Math.ceil(s / 60);
	return `${min} minute${min === 1 ? "" : "s"}`;
}

/** FSRS-7 with the user's retention, maximum interval and fuzz settings. */
export class Scheduler {
	private s: Core;

	constructor(settings: RetainSettings) {
		this.s = definition.create({
			config: {
				fractionalDays: true,
				weights: migrateFSRS7Parameters(),
				enableShortTerm: true,
				desiredRetention: settings.retention,
				learningSteps: [...defaultLearningSteps],
				relearningSteps: [...defaultRelearningSteps],
				// FSRS-7 would otherwise skip learning steps on new cards (Good → days instead of 10m).
				allowModelOverride: false,
				enableFuzz: settings.fuzz,
				maximumInterval: settings.maxInterval,
			},
		});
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
