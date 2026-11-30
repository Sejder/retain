import { debounce, getAllTags, MarkdownView, Notice, parseFrontMatterTags, Plugin, TAbstractFile, TFile } from "obsidian";
import { deckFromTag, listPrefix, parseNote, tagBase } from "./parser";
import { Scheduler } from "./scheduler";
import { RetainSettingTab } from "./ui/SettingTab";
import { CardStore, LiveCard, mergeData, normalizeData, RetainData } from "./store";
import { DEFAULT_SETTINGS } from "./settings";
import type { ParseOptions } from "./parser";
import type { CardFilter } from "./queue";
import { RetainModal } from "./ui/RetainModal";
import { StatsModal } from "./ui/StatsModal";

export default class RetainPlugin extends Plugin {
	db!: RetainData;
	store!: CardStore;
	scheduler!: Scheduler;
	/** Deck paths collapsed in the deck list; kept for the session. */
	readonly collapsed = new Set<string>();
	/** Called whenever the card index or review state changes. */
	readonly listeners = new Set<() => void>();
	private statusEl!: HTMLElement;
	private requestSave = debounce(() => void this.saveData(this.db), 1000, true);
	/** Typing a new tag or separator triggers one rescan once typing stops. */
	private requestRescan = debounce(() => void this.rescan(false), 1000, true);

	async onload(): Promise<void> {
		const raw: unknown = await this.loadData();
		this.db = normalizeData(raw);
		this.store = new CardStore(this.db);
		this.scheduler = await this.createScheduler();
		await this.migrateToFsrs7(raw);

		this.addSettingTab(new RetainSettingTab(this.app, this));
		this.addRibbonIcon("layers", "Review flashcards", () => this.openDecks());

		this.addCommand({ id: "review", name: "Review flashcards", callback: () => this.openDecks() });
		this.addCommand({
			id: "review-current-note",
			name: "Review flashcards in current note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.store.hasFile(file.path)) return false;
				if (!checking) this.openReview({ path: file.path }, file.basename);
				return true;
			},
		});
		this.addCommand({ id: "stats", name: "Open stats", callback: () => new StatsModal(this.app, this).open() });
		this.addCommand({ id: "rescan", name: "Rescan vault", callback: () => void this.rescan(true) });

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("mod-clickable");
		this.statusEl.addEventListener("click", () => this.openDecks());

		this.app.workspace.onLayoutReady(async () => {
			// Listen before the first scan, so edits made while a large vault is being scanned aren't missed.
			this.registerEvent(
				this.app.metadataCache.on("changed", (file, data) => {
					void this.scanFile(file, data).then((touched) => touched && this.changed());
				}),
			);
			this.registerEvent(
				this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
					if (!(file instanceof TFile) || !this.store.hasFile(oldPath)) return;
					this.store.renameFile(oldPath, file.path);
					this.changed();
				}),
			);
			this.registerEvent(
				this.app.vault.on("delete", (file: TAbstractFile) => {
					if (!(file instanceof TFile) || !this.store.hasFile(file.path)) return;
					this.store.removeFile(file.path);
					this.changed();
				}),
			);
			await this.scanVault(this.store);
		});
		this.registerInterval(window.setInterval(() => this.updateStatus(), 60_000));
	}

	onunload(): void {
		void this.saveData(this.db);
	}

	/** Persists (debounced) and refreshes anything showing counts. */
	changed(): void {
		this.requestSave();
		this.updateStatus();
		for (const l of this.listeners) l();
	}

	/**
	 * 0.2.4 moved from FSRS-6 to FSRS-7. Cards still holding FSRS-6 state get their memory rebuilt from the
	 * review log. Runs on every load, so cards synced from a device on an older version are converted too.
	 */
	private async migrateToFsrs7(raw: unknown): Promise<void> {
		if (!this.store.hasLegacy()) return;
		const backup = `${this.manifest.dir}/data.fsrs6-backup.json`;
		const { adapter } = this.app.vault;
		if (!(await adapter.exists(backup))) await adapter.write(backup, JSON.stringify(raw, null, "\t"));
		const { migrated, fallback } = this.store.migrateLegacy((h) => this.scheduler.replay(h));
		await this.saveData(this.db);
		console.info(
			`Retain: moved ${migrated} cards to FSRS-7` +
				(fallback ? `, ${fallback} without full history kept their old memory` : "") +
				`. Backup: ${backup}`,
		);
	}

	get parseOptions(): ParseOptions {
		return { tag: this.db.settings.tag, separator: this.db.settings.separator };
	}

	/** Settings are sanitized on load and on edit, so this only falls back if ts-fsrs still refuses them. */
	private async createScheduler(): Promise<Scheduler> {
		try {
			return await Scheduler.create(this.db.settings);
		} catch (e) {
			console.error("Retain: invalid scheduling settings, using defaults", e);
			new Notice("Retain: invalid scheduling settings, using the defaults.");
			return Scheduler.create(DEFAULT_SETTINGS);
		}
	}

	/**
	 * data.json changed on disk, e.g. synced from another device. Merge instead of letting the next save
	 * overwrite it: per card the more recent review wins, and both review logs are kept.
	 */
	async onExternalSettingsChange(): Promise<void> {
		const raw: unknown = await this.loadData();
		if (!raw) return;
		const { tag, separator } = this.db.settings;
		mergeData(this.db, normalizeData(raw));
		this.scheduler = await this.createScheduler();
		await this.migrateToFsrs7(raw);
		if (this.db.settings.tag !== tag || this.db.settings.separator !== separator) this.requestRescan();
		this.changed();
	}

	async saveSettings(rescan = false): Promise<void> {
		this.scheduler = await this.createScheduler();
		await this.saveData(this.db);
		if (rescan) this.requestRescan();
	}

	/** Rebuilds the card index. The current one stays in use until the new one is complete. */
	async rescan(notify: boolean): Promise<void> {
		const store = new CardStore(this.db);
		await this.scanVault(store);
		this.store = store;
		this.changed();
		if (notify) new Notice(`Retain: ${this.store.live.size} cards`);
	}

	openDecks(): void {
		new RetainModal(this.app, this).open();
	}

	openReview(filter: CardFilter, label: string): void {
		new RetainModal(this.app, this, { filter, label }).open();
	}

	private async scanVault(store: CardStore): Promise<void> {
		for (const file of this.app.vault.getMarkdownFiles()) await this.scanFile(file, undefined, undefined, store);
		store.pruneOrphans();
		this.changed();
	}

	/**
	 * Re-indexes one note. Returns whether it holds (or held) flashcards.
	 * `edited` tells the store which card was just rewritten in the editor.
	 */
	private async scanFile(
		file: TFile,
		content?: string,
		edited?: { from: string; question: string },
		store = this.store,
	): Promise<boolean> {
		if (file.extension !== "md") return false;
		const cache = this.app.metadataCache.getFileCache(file);
		const base = tagBase(this.db.settings.tag);
		const tagged = !cache || (getAllTags(cache) ?? []).some((t) => deckFromTag(t, base) !== null);
		if (!tagged) {
			if (!store.hasFile(file.path)) return false;
			store.reconcileFile(file.path, []);
			return true;
		}
		const text = content ?? (await this.app.vault.cachedRead(file));
		const fmTags = parseFrontMatterTags(cache?.frontmatter) ?? [];
		store.reconcileFile(file.path, parseNote(text, this.parseOptions, fmTags), new Date(), edited);
		return true;
	}

	updateStatus(): void {
		const now = new Date();
		let due = 0;
		for (const id of this.store.live.keys()) {
			const d = this.store.due(id);
			if (d !== null && d <= now) due++;
		}
		this.statusEl.setText(due > 0 ? `${due} due` : "");
		this.statusEl.setAttr("aria-label", "Review flashcards");
	}

	async openSource(card: LiveCard): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(card.path);
		if (!(file instanceof TFile)) return;
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file, { eState: { line: card.line } });
		if (leaf.view instanceof MarkdownView) {
			const pos = { line: card.line, ch: 0 };
			leaf.view.editor.setCursor(pos);
			leaf.view.editor.scrollIntoView({ from: pos, to: { line: card.endLine, ch: 0 } }, true);
		}
	}

	/**
	 * Rewrites a card in its note and keeps its review state. Returns the updated card.
	 * A line break in either side turns a single-line card into a block card.
	 */
	async editCard(card: LiveCard, question: string, answer: string): Promise<LiveCard | null> {
		const file = this.app.vault.getAbstractFileByPath(card.path);
		if (!(file instanceof TFile)) return null;
		const opts = this.parseOptions;
		const sep = opts.separator;
		question = question.trim();
		answer = answer.trim();
		const block = card.endLine > card.line || question.includes("\n") || answer.includes("\n");
		const body = block ? `${question}\n${sep}\n${answer}` : `${question}${sep}${answer}`;
		// The new text must parse back to exactly this card.
		const check = parseNote(`#${tagBase(opts.tag)}\n\n${body}`, opts);
		if (check.length !== 1 || check[0].question !== question || check[0].answer !== answer) {
			new Notice(
				block
					? `Neither side can be empty, contain a blank line outside code blocks, or contain "${sep}".`
					: `Neither side can be empty, the question can't contain "${sep}", and the answer can't start with "${sep.slice(-1)}".`,
			);
			return null;
		}

		const fmTags = parseFrontMatterTags(this.app.metadataCache.getFileCache(file)?.frontmatter) ?? [];
		let line = -1;
		let quoted = false;
		const text = await this.app.vault.process(file, (data) => {
			const same = (c: { question: string; answer: string }) => c.question === card.question && c.answer === card.answer;
			const found = parseNote(data, opts, fmTags).filter(same);
			const old = found.find((c) => c.line === card.line) ?? found[0];
			if (!old) return data;
			const lines = data.split("\n");
			// Multiline cards are plain paragraphs; one can't sit inside a quote or callout.
			if (block && old.endLine === old.line && listPrefix(lines[old.line]).includes(">")) {
				quoted = true;
				return data;
			}
			const cr = lines[old.line].endsWith("\r") ? "\r" : "";
			let replacement: string[];
			if (!block) {
				replacement = [`${listPrefix(lines[old.line])}${question}${sep}${answer}`];
			} else {
				replacement = body.split("\n");
				// A single-line card turning into a block needs blank lines around it to be its own paragraph.
				if (old.endLine === old.line) {
					if (old.line > 0 && lines[old.line - 1].trim()) replacement.unshift("");
					if (old.line + 1 < lines.length && lines[old.line + 1].trim()) replacement.push("");
				}
			}
			line = replacement[0] === "" ? old.line + 1 : old.line;
			lines.splice(old.line, old.endLine - old.line + 1, ...replacement.map((l) => l + cr));
			return lines.join("\n");
		});
		if (quoted) {
			new Notice("A card inside a quote or callout has to stay on one line.");
			return null;
		}
		if (line < 0) {
			new Notice("Couldn't find this card in its note anymore.");
			return null;
		}

		await this.scanFile(file, text, { from: card.id, question });
		const updated = [...this.store.live.values()].find((c) => c.path === card.path && c.line === line) ?? null;
		if (!updated) new Notice("Saved, but the note no longer reads this as a flashcard.");
		this.changed();
		return updated;
	}
}
