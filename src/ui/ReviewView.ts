import { Component, debounce, MarkdownRenderer, Notice } from "obsidian";
import { Grade, Rating } from "ts-fsrs";
import type RetainPlugin from "../main";
import { buildCramQueue, buildReviewQueue, CardFilter, Session } from "../queue";
import { formatWait, GRADES } from "../scheduler";
import { LiveCard, localDate, Snapshot } from "../store";
import { header, iconButton, Mode, RetainModal } from "./RetainModal";

const GRADE_LABELS: Record<Grade, string> = {
	[Rating.Again]: "Again",
	[Rating.Hard]: "Hard",
	[Rating.Good]: "Good",
	[Rating.Easy]: "Easy",
};

interface UndoEntry {
	id: string;
	/** Undefined in cram mode, where nothing is written. */
	snap?: Snapshot;
}

/** One review sitting inside the modal: shows cards, grades them, supports undo and editing. */
export class ReviewView {
	private session: Session;
	private current: LiveCard | null = null;
	private revealed = false;
	private editing = false;
	private undoStack: UndoEntry[] = [];
	/** Cards graded this session, for the progress bar. */
	private reviewed = 0;
	private component = new Component();

	constructor(
		private plugin: RetainPlugin,
		private modal: RetainModal,
		private el: HTMLElement,
		private filter: CardFilter,
		private label: string,
		private mode: Mode,
	) {
		const now = new Date();
		const s = plugin.db.settings;
		const ids =
			mode === "review"
				? buildReviewQueue(plugin.store, filter, now, s.newPerDay, localDate(now))
				: buildCramQueue(plugin.store, filter);
		this.session = new Session(ids);
		this.component.load();
		this.nextCard();
	}

	destroy(): void {
		this.component.unload();
	}

	/** Keyboard handling; returns false when the key was used. */
	handleKey(evt: KeyboardEvent): boolean {
		const target = evt.target as HTMLElement | null;
		// Escape leaves the editor; returning false stops RetainModal from closing the review.
		if (this.editing && evt.key === "Escape") return this.stopEditing(), false;
		if (this.editing || target?.closest("input, textarea, select")) return true;
		// Enter or Space on a focused button presses that button, not the review shortcut.
		if ((evt.key === " " || evt.key === "Enter") && target?.closest("button, [role=button], a")) return true;
		const mod = evt.ctrlKey || evt.metaKey;
		if (mod && evt.key.toLowerCase() === "z") return this.undo(), false;
		if (mod || evt.altKey) return true;

		if (evt.key === " " || evt.key === "Enter") {
			if (!this.current) {
				if (!this.session.nextAvailable) return true;
				this.nextCard(true);
				return false;
			}
			if (this.revealed) this.grade(Rating.Good);
			else this.reveal();
			return false;
		}
		const n = Number(evt.key);
		if (this.revealed && n >= 1 && n <= 4) return this.grade(GRADES[n - 1]), false;
		switch (evt.key.toLowerCase()) {
			case "u":
				return this.undo(), false;
			case "e":
				if (this.current) this.startEdit();
				return false;
			case "o":
				if (this.current) void this.openSource();
				return false;
		}
		return true;
	}

	/** Pulls in cards that fell due, or were added to notes, since the session started. */
	private refill(): number {
		if (this.mode !== "review") return 0;
		const now = new Date();
		const { store, db } = this.plugin;
		const ids = buildReviewQueue(store, this.filter, now, db.settings.newPerDay, localDate(now));
		return this.session.add(ids, (id) => store.isNew(id));
	}

	/** Shows the next card. `ahead` skips the minimum gap when only just-answered cards are left. */
	private nextCard(ahead = false): void {
		this.refill();
		// Drop cards deleted from their notes since the session started.
		const { live } = this.plugin.store;
		this.session.retain((id) => live.has(id));
		const id = this.session.next(new Date()) ?? (ahead ? this.session.studyAhead() : null);
		this.current = id === null ? null : this.plugin.store.live.get(id)!;
		this.revealed = false;
		this.editing = false;
		this.render();
	}

	private reveal(): void {
		this.revealed = true;
		this.render();
	}

	private grade(rating: Grade): void {
		const card = this.current;
		if (!card || !this.revealed) return;
		const now = new Date();
		const { store, scheduler } = this.plugin;

		if (this.mode === "cram") {
			this.undoStack.push({ id: card.id });
			if (rating === Rating.Again) this.session.pushBack(card.id);
		} else {
			const snap = store.snapshot(card.id);
			const wasNew = store.isNew(card.id);
			const { card: next, revlog } = scheduler.grade(store.getFsrs(card.id, now), now, rating);
			snap.logEntry = store.applyReview(card.id, next, revlog);
			if (wasNew) store.bumpNew(card.deck, localDate(now));
			this.session.requeue(card.id, next.dueAt, now);
			this.undoStack.push({ id: card.id, snap });
			this.plugin.changed();
		}
		this.reviewed++;
		this.nextCard();
	}

	private undo(): void {
		const entry = this.undoStack.pop();
		if (!entry) return;
		this.reviewed--;
		if (this.current) this.session.putBack(this.current.id);
		if (entry.snap) {
			this.plugin.store.restore(entry.snap);
			this.plugin.changed();
		}
		this.session.putBack(entry.id);
		this.nextCard();
	}

	private async openSource(): Promise<void> {
		if (!this.current) return;
		const card = this.current;
		this.modal.close();
		await this.plugin.openSource(card);
	}

	private startEdit(): void {
		this.editing = true;
		this.render();
	}

	private stopEditing(): void {
		this.editing = false;
		this.render();
	}

	private render(): void {
		this.component.unload();
		this.component = new Component();
		this.component.load();
		this.el.empty();
		// Keys go to the review, not to whichever header button Obsidian focused when the modal opened.
		// Tabbing to a button still lets Enter/Space press it (see handleKey).
		if (!this.editing) {
			this.el.tabIndex = -1;
			const focus = () => !this.editing && this.el.focus({ preventScroll: true });
			focus();
			// Obsidian focuses the modal's first button right after it opens; take focus back.
			window.setTimeout(focus, 0);
		}

		const h = header(this.el, this.mode === "cram" ? "shuffle" : "layers", this.label);
		h.el.addClass("retain-review-header");
		h.el.prepend(iconButton(h.el, "arrow-left", "Back to decks", () => this.modal.showDecks()));

		const left = this.session.remaining + (this.current ? 1 : 0);
		if (left) h.right.createDiv({ cls: "retain-remaining", text: `${left} left` });
		const undo = iconButton(h.right, "undo-2", "Undo (U)", () => this.undo());
		undo.toggleClass("is-disabled", this.undoStack.length === 0);
		if (this.current) {
			iconButton(h.right, "file-text", "Open note (O)", () => void this.openSource());
			iconButton(h.right, "pencil", "Edit card (E)", () => this.startEdit());
		}
		iconButton(h.right, "x", "Close", () => this.modal.close());

		const total = this.reviewed + this.session.remaining + (this.current ? 1 : 0);
		const progress = this.el.createDiv({ cls: "retain-progress", attr: { role: "progressbar" } });
		progress.createDiv("retain-progress-fill").setCssProps({
			"--retain-progress": `${total ? (100 * this.reviewed) / total : 100}%`,
		});

		if (!this.current) {
			const done = this.el.createDiv("retain-done");
			const waiting = this.session.nextAvailable;
			if (waiting) {
				// Only cards answered moments ago are left; they come back once a minimum gap has passed.
				const title = done.createDiv({ cls: "retain-done-title" });
				const setTitle = (at: Date) => title.setText(`Next card in ${formatWait(at.getTime() - Date.now())}`);
				setTitle(waiting);
				const n = this.session.remaining;
				done.createDiv({
					cls: "retain-done-sub",
					text: `${n === 1 ? "1 card is" : `${n} cards are`} waiting for their next step. Retain continues automatically, or press Space to review now.`,
				});
				new ButtonRow(done)
					.button("Back to decks", false, () => this.modal.showDecks())
					.button("Review now", true, () => this.nextCard(true), "Space");
				this.component.registerInterval(
					window.setInterval(() => {
						const next = this.session.nextAvailable;
						if (this.refill() || !next || next.getTime() <= Date.now()) this.nextCard();
						else setTitle(next);
					}, 2_000),
				);
				return;
			}
			done.createDiv({ cls: "retain-done-title", text: "All done for now" });
			done.createDiv({
				cls: "retain-done-sub",
				text: this.mode === "cram" ? "You went through every card." : "Nothing else is due in this deck.",
			});
			new ButtonRow(done).button("Back to decks", true, () => this.modal.showDecks());
			// Keep checking so cards falling due while this screen is open show up without reopening.
			if (this.mode === "review") {
				this.component.registerInterval(
					window.setInterval(() => {
						if (this.refill()) this.nextCard();
					}, 30_000),
				);
			}
			return;
		}

		if (this.editing) return this.renderEditor(this.current);

		const body = this.el.createDiv("retain-card").createDiv("retain-card-inner");
		if (this.mode === "cram") body.createDiv({ cls: "retain-badge", text: "Cram: schedule unchanged" });
		else if (this.plugin.store.isNew(this.current.id)) body.createDiv({ cls: "retain-badge", text: "New" });
		this.renderMarkdown(body.createDiv("retain-question"), this.current.question);
		if (this.revealed) {
			body.createEl("hr");
			this.renderMarkdown(body.createDiv("retain-answer"), this.current.answer);
		}

		const actions = this.el.createDiv("retain-actions");
		if (!this.revealed) {
			new ButtonRow(actions).button("Show answer", true, () => this.reveal(), "Space");
			return;
		}
		const showPreview = this.mode === "review" && this.plugin.db.settings.showPreviews;
		const previews = showPreview
			? this.plugin.scheduler.preview(this.plugin.store.getFsrs(this.current.id), new Date())
			: null;
		const row = new ButtonRow(actions, "retain-grades");
		for (const g of GRADES) {
			row.button(GRADE_LABELS[g], g === Rating.Good, () => this.grade(g), String(g), previews?.[g], `retain-grade-${g}`);
		}
	}

	private renderEditor(card: LiveCard): void {
		const form = this.el.createDiv("retain-card retain-editor");
		const q = this.editField(form, "Question", card.question, card.path);
		const a = this.editField(form, "Answer", card.answer, card.path);
		form.createDiv({ cls: "retain-edit-hint", text: "A line break makes it a multiline card. Ctrl/Cmd+Enter saves." });

		let saving = false;
		const save = async () => {
			// Ctrl+Enter twice in a row would otherwise rewrite the note twice from a stale card.
			if (saving) return;
			saving = true;
			const updated = await this.plugin.editCard(card, q.value, a.value).finally(() => (saving = false));
			if (!updated) return;
			for (const e of this.undoStack) {
				if (e.id !== card.id) continue;
				e.id = updated.id;
				if (e.snap) e.snap.id = updated.id;
			}
			this.current = updated;
			this.editing = false;
			new Notice("Card updated");
			this.render();
		};
		const actions = this.el.createDiv("retain-actions");
		new ButtonRow(actions).button("Cancel", false, () => this.stopEditing()).button("Save", true, () => void save());
		form.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				void save();
			}
		});
		window.setTimeout(() => q.focus(), 0);
	}

	/** A text field with a rendered preview underneath that follows what you type. */
	private editField(form: HTMLElement, label: string, value: string, path: string): HTMLTextAreaElement {
		const field = form.createDiv("retain-edit-field");
		field.createEl("label", { text: label });
		const input = field.createEl("textarea", { cls: "retain-edit-input", attr: { rows: String(Math.min(8, Math.max(2, value.split("\n").length))), "aria-label": label } });
		input.value = value;
		const preview = field.createDiv({ cls: "retain-edit-preview markdown-rendered", attr: { "aria-label": `${label} preview` } });
		let rendered: Component | null = null;
		const update = () => {
			if (rendered) this.component.removeChild(rendered);
			rendered = this.component.addChild(new Component());
			preview.empty();
			const md = input.value.trim();
			preview.toggleClass("is-empty", !md);
			if (md) void MarkdownRenderer.render(this.plugin.app, md, preview, path, rendered);
			else preview.setText("Nothing to preview");
		};
		update();
		input.addEventListener("input", debounce(update, 150, true));
		return input;
	}

	private renderMarkdown(el: HTMLElement, md: string): void {
		void MarkdownRenderer.render(this.plugin.app, md, el, this.current?.path ?? "", this.component);
	}
}

class ButtonRow {
	private row: HTMLElement;

	constructor(parent: HTMLElement, cls = "") {
		this.row = parent.createDiv({ cls: `retain-button-row ${cls}`.trim() });
	}

	button(text: string, cta: boolean, onClick: () => void, key?: string, sub?: string, cls?: string): this {
		const b = this.row.createEl("button", { cls: cls ?? "" });
		if (cta) b.addClass("mod-cta");
		b.createSpan({ cls: "retain-button-text", text });
		if (sub) b.createSpan({ cls: "retain-button-sub", text: sub });
		if (key) b.createSpan({ cls: "retain-button-key", text: key });
		b.addEventListener("click", onClick);
		return this;
	}
}
