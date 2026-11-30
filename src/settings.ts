export interface RetainSettings {
	/** Tag that marks flashcards, e.g. "#flashcards". Subtags become decks. */
	tag: string;
	/** Separator between question and answer on a single line. */
	separator: string;
	/** Max new cards introduced per deck per day. */
	newPerDay: number;
	/** FSRS target retention (0.7–0.99). */
	retention: number;
	/** Max interval in days. */
	maxInterval: number;
	fuzz: boolean;
	showPreviews: boolean;
}

export const DEFAULT_SETTINGS: RetainSettings = {
	tag: "#flashcards",
	separator: "::",
	newPerDay: 20,
	retention: 0.9,
	maxInterval: 36500,
	fuzz: true,
	showPreviews: true,
};

/**
 * Coerces stored or typed settings into valid ones, falling back to defaults. ts-fsrs throws on
 * out-of-range values, so a bad maximum interval or retention would otherwise stop the plugin loading.
 */
export function sanitizeSettings(raw: unknown): RetainSettings {
	const s = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) } as Record<keyof RetainSettings, unknown>;
	const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
	const str = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
	const tag = str(s.tag, DEFAULT_SETTINGS.tag);
	return {
		tag: tag.startsWith("#") ? tag : `#${tag}`,
		separator: str(s.separator, DEFAULT_SETTINGS.separator),
		newPerDay: Math.max(0, Math.round(num(s.newPerDay, DEFAULT_SETTINGS.newPerDay))),
		retention: Math.min(0.99, Math.max(0.7, num(s.retention, DEFAULT_SETTINGS.retention))),
		maxInterval: Math.max(1, Math.round(num(s.maxInterval, DEFAULT_SETTINGS.maxInterval))),
		fuzz: typeof s.fuzz === "boolean" ? s.fuzz : DEFAULT_SETTINGS.fuzz,
		showPreviews: typeof s.showPreviews === "boolean" ? s.showPreviews : DEFAULT_SETTINGS.showPreviews,
	};
}
