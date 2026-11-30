export interface ParseOptions {
	/** Flashcard tag, with or without the leading "#". */
	tag: string;
	separator: string;
}

export interface ParsedCard {
	question: string;
	answer: string;
	/** Deck path, e.g. "ml/w01", or "default" for the bare tag. */
	deck: string;
	/** 0-based line number in the note. */
	line: number;
	/** Last line of the card; equals `line` for single-line cards. */
	endLine: number;
}

const TAG_RE = /(?:^|\s)#([\p{L}\p{N}_\-/]+)/gu;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const TAG_ONLY_RE = /^\s*(?:#[\p{L}\p{N}_\-/]+\s*)+$/u;
/** Indentation, quote/callout markers (">"), a list marker and a task checkbox ("[ ]"), in that order. */
const LIST_PREFIX_RE = /^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?)?/;
const FENCE_OPEN_RE = /^\s*(?:>\s?)*(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^\s*(?:>\s?)*(`{3,}|~{3,})\s*$/;
const TABLE_ROW_RE = /^\s*\|/;
const SR_COMMENT_RE = /\s*<!--SR:.*?-->\s*$/;

/** Leading list, quote or task marker ("- ", "> ", "- [ ] ") of a line, kept when a card is edited. */
export function listPrefix(line: string): string {
	return LIST_PREFIX_RE.exec(line)?.[0] ?? "";
}

export function tagBase(tag: string): string {
	return tag.replace(/^#/, "").toLowerCase();
}

/** Deck for a tag like "flashcards/ml/w01" given base "flashcards", or null if unrelated. */
export function deckFromTag(tag: string, base: string): string | null {
	const t = tag.replace(/^#/, "");
	const lower = t.toLowerCase();
	if (lower === base) return "default";
	// Obsidian treats tags case-insensitively, so #flashcards/ML and #flashcards/ml are one deck.
	if (lower.startsWith(base + "/")) return lower.slice(base.length + 1);
	return null;
}

/** Length of the run of `ch` starting at `i`. */
function runLength(line: string, i: number, ch: string): number {
	let n = 0;
	while (line[i + n] === ch) n++;
	return n;
}

/** End of the inline code span opening at `i` (a run of backticks), or -1 if it's never closed. */
function codeSpanEnd(line: string, i: number): number {
	const n = runLength(line, i, "`");
	for (let k = i + n; k < line.length; ) {
		const m = runLength(line, k, "`");
		if (m === n) return k + n;
		k += m || 1;
	}
	return -1;
}

/** End of the HTML comment opening at `i`; a comment left open runs to the end of the line. */
function commentEnd(line: string, i: number): number {
	const close = line.indexOf("-->", i + 4);
	return close < 0 ? line.length : close + 3;
}

/** The line with inline code spans and HTML comments blanked out, so tags inside them don't count. */
function withoutCode(line: string): string {
	let out = "";
	for (let i = 0; i < line.length; ) {
		const end = line[i] === "`" ? codeSpanEnd(line, i) : line.startsWith("<!--", i) ? commentEnd(line, i) : -1;
		if (end >= 0) {
			out += " ";
			i = end;
		} else {
			out += line[i++];
		}
	}
	return out;
}

function findDeckTag(text: string, base: string): string | null {
	for (const m of withoutCode(text).matchAll(TAG_RE)) {
		const deck = deckFromTag(m[1], base);
		if (deck !== null) return deck;
	}
	return null;
}

/**
 * Index of the first separator outside inline code and HTML comments, or -1. Code spans follow
 * CommonMark: a run of backticks closes only at a run of the same length; an unmatched run is literal.
 */
function findSeparator(line: string, sep: string): number {
	for (let i = 0; i < line.length; ) {
		if (line[i] === "`") {
			const end = codeSpanEnd(line, i);
			i = end >= 0 ? end : i + runLength(line, i, "`");
			continue;
		}
		if (line.startsWith("<!--", i)) {
			i = commentEnd(line, i);
			continue;
		}
		if (line.startsWith(sep, i)) return i;
		i++;
	}
	return -1;
}

/** Splits a single-line card. Returns null for non-cards and reversed (e.g. ":::") cards. */
export function splitCard(line: string, sep: string): { question: string; answer: string } | null {
	const body = line.replace(LIST_PREFIX_RE, "");
	const idx = findSeparator(body, sep);
	if (idx < 0) return null;
	// A longer run of the separator's last char (":::") is the reversed format, which we don't support.
	if (body[idx + sep.length] === sep[sep.length - 1]) return null;
	const question = body.slice(0, idx).trim();
	const answer = body.slice(idx + sep.length).replace(SR_COMMENT_RE, "").trim();
	if (!question || !answer) return null;
	return { question, answer };
}

/**
 * Finds single-line and block cards in a note. Only lines inside a flashcard-tagged scope count:
 * under a heading carrying the tag (until the next heading of the same or higher level),
 * or anywhere when the note itself carries the tag (frontmatter or a body line).
 */
export function parseNote(text: string, opts: ParseOptions, frontmatterTags: string[] = []): ParsedCard[] {
	const base = tagBase(opts.tag);
	const lines = text.split(/\r?\n/);

	// Classify lines: frontmatter, fenced code, $$ math blocks, multi-line HTML comments and table rows
	// are never cards or tags.
	const skip = new Array<boolean>(lines.length).fill(false);
	let i = 0;
	if (lines[0]?.trim() === "---") {
		skip[0] = true;
		for (i = 1; i < lines.length; i++) {
			skip[i] = true;
			if (lines[i].trim() === "---") {
				i++;
				break;
			}
		}
	}
	const bodyStart = i;
	// A fence closes at a run of the same character at least as long as the one that opened it.
	let fence: string | null = null;
	let inMath = false;
	let inComment = false;
	for (; i < lines.length; i++) {
		const line = lines[i];
		if (fence) {
			skip[i] = true;
			const close = FENCE_CLOSE_RE.exec(line)?.[1];
			if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
			continue;
		}
		if (inComment) {
			skip[i] = true;
			if (line.includes("-->")) inComment = false;
			continue;
		}
		if (!inMath) {
			const open = FENCE_OPEN_RE.exec(line)?.[1];
			if (open) {
				fence = open;
				skip[i] = true;
				continue;
			}
			const comment = line.lastIndexOf("<!--");
			if (comment >= 0 && line.indexOf("-->", comment) < 0) {
				inComment = true;
				skip[i] = true;
				continue;
			}
		}
		// "$$" opens or closes display math wherever it sits on the line, e.g. "$$\begin{aligned}".
		const toggles = line.split("$$").length - 1;
		if (inMath || toggles % 2 === 1) skip[i] = true;
		if (toggles % 2 === 1) inMath = !inMath;
		if (!skip[i] && TABLE_ROW_RE.test(line)) skip[i] = true;
	}

	let noteDeck: string | null = null;
	for (const t of frontmatterTags) {
		noteDeck = deckFromTag(t, base);
		if (noteDeck !== null) break;
	}
	if (noteDeck === null) {
		// A tag inside a card (e.g. in a multiline answer) is card text, not the note's tag.
		const inCard = blockCardLines(lines, skip, bodyStart, opts.separator);
		for (let j = bodyStart; j < lines.length && noteDeck === null; j++) {
			if (skip[j] || inCard[j] || HEADING_RE.test(lines[j])) continue;
			if (findSeparator(lines[j], opts.separator) >= 0) continue;
			noteDeck = findDeckTag(lines[j], base);
		}
	}

	const cards: ParsedCard[] = [];
	const scopes: { level: number; deck: string }[] = [];
	// Paragraphs: runs of lines between blank lines and headings. Blank lines inside code or math don't split them.
	let para: number[] = [];
	const flush = () => {
		const deck = scopes.length ? scopes[scopes.length - 1].deck : noteDeck;
		if (deck !== null && para.length) cards.push(...paragraphCards(lines, para, skip, opts.separator, deck));
		para = [];
	};
	for (let j = bodyStart; j < lines.length; j++) {
		const line = lines[j];
		if (!skip[j] && !line.trim()) {
			flush();
			continue;
		}
		// A line of only tags opening a paragraph (e.g. the note's tag right above a card) isn't card text.
		if (!skip[j] && !para.length && TAG_ONLY_RE.test(line)) continue;
		const h = skip[j] ? null : HEADING_RE.exec(line);
		if (h) {
			flush();
			const level = h[1].length;
			while (scopes.length && scopes[scopes.length - 1].level >= level) scopes.pop();
			const deck = findDeckTag(h[2], base);
			if (deck !== null) scopes.push({ level, deck });
			continue;
		}
		para.push(j);
	}
	flush();
	return cards;
}

/** Lines belonging to paragraphs that contain a bare separator line, i.e. multiline cards. */
function blockCardLines(lines: string[], skip: boolean[], start: number, sep: string): boolean[] {
	const out = new Array<boolean>(lines.length).fill(false);
	let para: number[] = [];
	const flush = () => {
		if (para.some((j) => !skip[j] && lines[j].trim() === sep)) for (const j of para) out[j] = true;
		para = [];
	};
	for (let j = start; j < lines.length; j++) {
		if (!skip[j] && (!lines[j].trim() || HEADING_RE.test(lines[j]))) flush();
		else if (skip[j] || para.length || !TAG_ONLY_RE.test(lines[j])) para.push(j);
	}
	flush();
	return out;
}

/**
 * Cards in one paragraph. A paragraph with exactly one bare separator line and no single-line
 * cards is a block card: everything above the separator is the question, everything below the answer.
 * Otherwise each line is checked as a single-line card.
 */
function paragraphCards(lines: string[], para: number[], skip: boolean[], sep: string, deck: string): ParsedCard[] {
	const bare = para.filter((j) => !skip[j] && lines[j].trim() === sep);
	const inline = para.filter((j) => !skip[j] && lines[j].trim() !== sep && findSeparator(lines[j], sep) >= 0);
	if (bare.length === 1 && inline.length === 0) {
		const k = para.indexOf(bare[0]);
		const question = para.slice(0, k).map((j) => lines[j]).join("\n").trim();
		const answer = para.slice(k + 1).map((j) => lines[j]).join("\n").trim();
		if (!question || !answer) return [];
		return [{ question, answer, deck, line: para[0], endLine: para[para.length - 1] }];
	}
	const cards: ParsedCard[] = [];
	for (const j of inline) {
		const card = splitCard(lines[j], sep);
		if (card) cards.push({ ...card, deck, line: j, endLine: j });
	}
	return cards;
}

export type RewriteResult = { text: string; line: number } | { error: string };

/**
 * Replaces one card in a note's text with a new question and answer. `card` is the card as last
 * parsed; if the note changed since, the copy nearest its old line is used. Keeps list, quote and
 * task markers and CRLF line endings. A line break in either side makes it a multiline card, with
 * blank lines added around it when needed. Returns the new text and the card's first line.
 */
export function rewriteCard(
	text: string,
	card: Pick<ParsedCard, "question" | "answer" | "line" | "endLine">,
	question: string,
	answer: string,
	opts: ParseOptions,
	frontmatterTags: string[] = [],
): RewriteResult {
	const sep = opts.separator;
	question = question.trim();
	answer = answer.trim();
	const block = card.endLine > card.line || question.includes("\n") || answer.includes("\n");
	const body = block ? `${question}\n${sep}\n${answer}` : `${question}${sep}${answer}`;
	// The new text must parse back to exactly this card.
	const check = parseNote(`#${tagBase(opts.tag)}\n\n${body}`, opts);
	if (check.length !== 1 || check[0].question !== question || check[0].answer !== answer) {
		return {
			error: block
				? `Neither side can be empty, contain a blank line outside code blocks, or contain "${sep}".`
				: `Neither side can be empty, the question can't contain "${sep}", and the answer can't start with "${sep.slice(-1)}".`,
		};
	}

	const found = parseNote(text, opts, frontmatterTags).filter((c) => c.question === card.question && c.answer === card.answer);
	const old = found.sort((a, b) => Math.abs(a.line - card.line) - Math.abs(b.line - card.line))[0];
	if (!old) return { error: "Couldn't find this card in its note anymore." };
	const lines = text.split("\n");
	const prefix = listPrefix(lines[old.line]);
	// Multiline cards are plain paragraphs; one can't sit inside a quote or callout.
	if (block && old.endLine === old.line && prefix.includes(">")) {
		return { error: "A card inside a quote or callout has to stay on one line." };
	}
	const cr = lines[old.line].endsWith("\r") ? "\r" : "";
	let replacement: string[];
	if (!block) {
		replacement = [`${prefix}${question}${sep}${answer}`];
	} else {
		replacement = body.split("\n");
		// A single-line card turning into a block needs blank lines around it to be its own paragraph.
		if (old.endLine === old.line) {
			if (old.line > 0 && lines[old.line - 1].trim()) replacement.unshift("");
			if (old.line + 1 < lines.length && lines[old.line + 1].trim()) replacement.push("");
		}
	}
	lines.splice(old.line, old.endLine - old.line + 1, ...replacement.map((l) => l + cr));
	return { text: lines.join("\n"), line: replacement[0] === "" ? old.line + 1 : old.line };
}
