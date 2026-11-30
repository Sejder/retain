import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { deckFromTag, parseNote, rewriteCard, splitCard } from "../src/parser";

const opts = { tag: "#flashcards", separator: "::" };

const NOTE = `---
status: review
tags: [ml, ml/w01]
---
# Decision Trees
**Source:** lecture notes

## Intuition
Some text with a dataview field:: not a card

## Flashcards #flashcards/ml/w01
Entropy of a set with class fractions $p_i$?::$H(S)=-\\sum_i p_i\\log_2 p_i$
#parameters in a layer?::$mk+k$
- What does \`std::vector\` store?::A dynamic array
Reversed:::Card
Empty answer::
\`\`\`python
x = {"a"::1}
\`\`\`
$$
a::b
$$
### Subsection
Still in scope?::Yes

## Other section
Out of scope::Not a card
`;

describe("splitCard", () => {
	it("splits at the first separator and trims", () => {
		expect(splitCard("  Q ::  A::B ", "::")).toEqual({ question: "Q", answer: "A::B" });
	});
	it("rejects reversed cards and empty sides", () => {
		expect(splitCard("Q:::A", "::")).toBeNull();
		expect(splitCard("::A", "::")).toBeNull();
		expect(splitCard("Q::", "::")).toBeNull();
	});
	it("ignores separators in inline code", () => {
		expect(splitCard("Is `a::b` code?::yes", "::")).toEqual({ question: "Is `a::b` code?", answer: "yes" });
	});
	it("strips list markers and old SR comments", () => {
		expect(splitCard("- Q::A <!--SR:!2026-01-01,1,230-->", "::")).toEqual({ question: "Q", answer: "A" });
	});
	it("treats an unmatched backtick as literal and matches code spans by length", () => {
		expect(splitCard("What does ` do in bash?::command substitution", "::")).toEqual({ question: "What does ` do in bash?", answer: "command substitution" });
		expect(splitCard("``a`b``::answer", "::")).toEqual({ question: "``a`b``", answer: "answer" });
		expect(splitCard("``a::b``", "::")).toBeNull();
	});
	it("strips quote, callout and task markers", () => {
		expect(splitCard("> Q::A", "::")).toEqual({ question: "Q", answer: "A" });
		expect(splitCard("- [ ] Q::A", "::")).toEqual({ question: "Q", answer: "A" });
		expect(splitCard("> - [x] Q::A", "::")).toEqual({ question: "Q", answer: "A" });
	});
	it("ignores separators inside HTML comments", () => {
		expect(splitCard("<!-- a::b -->", "::")).toBeNull();
	});
});

describe("deckFromTag", () => {
	it("maps tags to decks", () => {
		expect(deckFromTag("#flashcards", "flashcards")).toBe("default");
		expect(deckFromTag("#flashcards/ml/w01", "flashcards")).toBe("ml/w01");
		expect(deckFromTag("#Flashcards/ML", "flashcards")).toBe("ml");
		expect(deckFromTag("#flashcardsx", "flashcards")).toBeNull();
	});
});

describe("parseNote", () => {
	const cards = parseNote(NOTE, opts);

	it("finds cards only inside the tagged heading scope", () => {
		expect(cards.map((c) => c.question)).toEqual([
			"Entropy of a set with class fractions $p_i$?",
			"#parameters in a layer?",
			"What does `std::vector` store?",
			"Still in scope?",
		]);
	});

	it("does not treat #tags inside cards as decks", () => {
		expect(new Set(cards.map((c) => c.deck))).toEqual(new Set(["ml/w01"]));
	});

	it("records 0-based line numbers", () => {
		const lines = NOTE.split("\n");
		for (const c of cards) expect(lines[c.line]).toContain(c.question);
	});

	it("uses a note-level tag for cards outside headings", () => {
		const text = "#flashcards/bio\n\nWhat is ATP?::Energy currency\n## Notes\nCell?::Unit of life";
		expect(parseNote(text, opts).map((c) => [c.question, c.deck])).toEqual([
			["What is ATP?", "bio"],
			["Cell?", "bio"],
		]);
	});

	it("uses frontmatter tags", () => {
		expect(parseNote("Q::A", opts, ["#flashcards/fm"])).toEqual([{ question: "Q", answer: "A", deck: "fm", line: 0, endLine: 0 }]);
	});

	it("doesn't take the note's tag from inline code or a card's answer", () => {
		expect(parseNote("See `#flashcards`\n\nkey:: value", opts)).toEqual([]);
		expect(parseNote("Q\n::\nsee #flashcards/y\n\nkey:: value", opts)).toEqual([]);
	});

	it("ignores untagged notes", () => {
		expect(parseNote("Q::A\nkey:: value", opts)).toEqual([]);
	});
});

describe("block cards", () => {
	const parse = (body: string) => parseNote(`#flashcards\n\n${body}`, opts);
	const qa = (body: string) => parse(body).map((c) => [c.question, c.answer]);

	it("splits a paragraph at a bare separator line", () => {
		const cards = parse("Steps of merge sort?\n::\n1. Split\n2. Sort\n3. Merge");
		expect(cards).toEqual([
			{ question: "Steps of merge sort?", answer: "1. Split\n2. Sort\n3. Merge", deck: "default", line: 2, endLine: 6 },
		]);
	});

	it("keeps code and math blocks, including blank lines inside them", () => {
		const body = "What prints?\n```python\nxs = [1, 2]\n\nprint(sum(xs))\n```\n::\n$$\n3\n$$";
		expect(qa(body)).toEqual([["What prints?\n```python\nxs = [1, 2]\n\nprint(sum(xs))\n```", "$$\n3\n$$"]]);
	});

	it("mixes with single-line cards in separate paragraphs", () => {
		expect(qa("a::b\n\nDefine a heap.\n::\nA tree\n\nc::d")).toEqual([
			["a", "b"],
			["Define a heap.", "A tree"],
			["c", "d"],
		]);
	});

	it("ends at a heading", () => {
		expect(qa("Q\n::\nA\n## Next\nmore text")).toEqual([["Q", "A"]]);
	});

	it("ends at a blank line", () => {
		expect(qa("Q\n::\nfirst\n\nsecond")).toEqual([["Q", "first"]]);
	});

	it("is not formed when the paragraph also has single-line cards", () => {
		expect(qa("a::b\nnote to self\n::\nc")).toEqual([["a", "b"]]);
	});

	it("is not formed with two separator lines or an empty side", () => {
		expect(qa("Q\n::\nA\n::\nB")).toEqual([]);
		expect(qa("Q\n::")).toEqual([]);
		expect(qa("::\nA")).toEqual([]);
	});

	it("closes a code fence only with a matching fence", () => {
		expect(qa("````\n```\nfake::card\n```\nstill::code\n````\nreal::card")).toEqual([["real", "card"]]);
		expect(qa("```\nfake::card\n```js\nalso::code\n```\nreal::card")).toEqual([["real", "card"]]);
	});

	it("keeps $$ blocks whose delimiters share a line with content", () => {
		expect(qa("Q\n::\n$$\\begin{aligned}\na\n\nb\n\\end{aligned}$$")).toEqual([["Q", "$$\\begin{aligned}\na\n\nb\n\\end{aligned}$$"]]);
	});

	it("skips tables and multi-line HTML comments", () => {
		expect(qa("| a::b | c |\n|---|---|\n\n<!--\nhidden::card\n-->\nreal::card")).toEqual([["real", "card"]]);
	});

	it("leaves a tag line right above the card out of the question", () => {
		const cards = parseNote("#flashcards\nWhat is X?\n::\nY", opts);
		expect(cards).toEqual([{ question: "What is X?", answer: "Y", deck: "default", line: 1, endLine: 3 }]);
	});

	it("ignores a separator line inside a code block", () => {
		expect(qa("Q\n```\n::\n```\nA")).toEqual([]);
	});

	it("stays out of untagged scopes", () => {
		expect(parseNote("Q\n::\nA", opts)).toEqual([]);
	});
});

// Optional sanity check against a real vault: VAULT=/path/to/vault npm test
const VAULT = process.env.VAULT;
describe.skipIf(!VAULT || !existsSync(VAULT))("real vault", () => {
	it("parses every note without errors and finds cards", () => {
		const walk = (dir: string): string[] =>
			readdirSync(dir).flatMap((f) => {
				if (f.startsWith(".")) return [];
				const p = join(dir, f);
				return statSync(p).isDirectory() ? walk(p) : p.endsWith(".md") ? [p] : [];
			});
		const decks = new Map<string, number>();
		for (const file of walk(VAULT!)) {
			for (const c of parseNote(readFileSync(file, "utf8"), opts)) decks.set(c.deck, (decks.get(c.deck) ?? 0) + 1);
		}
		console.log(Object.fromEntries([...decks].sort()));
		expect(decks.size).toBeGreaterThan(0);
	});
});

describe("rewriteCard", () => {
	const at = (text: string, question: string) => {
		const c = parseNote(text, opts).find((c) => c.question === question);
		if (!c) throw new Error(`no card ${question}`);
		return c;
	};
	const rewrite = (text: string, from: string, q: string, a: string) => rewriteCard(text, at(text, from), q, a, opts);

	it("edits a single-line card and keeps its list, task and quote markers", () => {
		const note = "#flashcards\n\n- Q::A\n- [ ] T::U\n> C::D";
		expect(rewrite(note, "Q", "Q2", "A2")).toEqual({ text: "#flashcards\n\n- Q2::A2\n- [ ] T::U\n> C::D", line: 2 });
		expect(rewrite(note, "T", "T2", "U")).toMatchObject({ text: "#flashcards\n\n- Q::A\n- [ ] T2::U\n> C::D" });
		expect(rewrite(note, "C", "C2", "D")).toMatchObject({ text: "#flashcards\n\n- Q::A\n- [ ] T::U\n> C2::D" });
	});

	it("keeps CRLF line endings", () => {
		expect(rewrite("#flashcards\r\n\r\nQ::A\r\nR::B\r\n", "Q", "Q2", "A")).toMatchObject({ text: "#flashcards\r\n\r\nQ2::A\r\nR::B\r\n" });
	});

	it("turns a single-line card into a multiline card with blank lines around it", () => {
		expect(rewrite("#flashcards\nQ::A\nR::B", "Q", "Q", "line 1\nline 2")).toEqual({
			text: "#flashcards\n\nQ\n::\nline 1\nline 2\n\nR::B",
			line: 2,
		});
	});

	it("edits a multiline card in place", () => {
		const note = "#flashcards\n\nQ\n::\nA\n\nR::B";
		expect(rewrite(note, "Q", "Q2", "A1\nA2")).toEqual({ text: "#flashcards\n\nQ2\n::\nA1\nA2\n\nR::B", line: 2 });
	});

	it("picks the copy at the card's line when the question appears twice", () => {
		const note = "#flashcards\n\nQ::A\n\nQ::A";
		expect(rewriteCard(note, { question: "Q", answer: "A", line: 4, endLine: 4 }, "Q", "B", opts)).toEqual({
			text: "#flashcards\n\nQ::A\n\nQ::B",
			line: 4,
		});
	});

	it("refuses invalid edits", () => {
		expect(rewrite("#flashcards\n\nQ::A", "Q", "has :: inside", "A")).toHaveProperty("error");
		expect(rewrite("#flashcards\n\nQ::A", "Q", "Q", "")).toHaveProperty("error");
		expect(rewrite("#flashcards\n\n> Q::A", "Q", "Q", "two\nlines")).toEqual({ error: "A card inside a quote or callout has to stay on one line." });
		expect(rewriteCard("#flashcards\n\nOther::card", { question: "Q", answer: "A", line: 2, endLine: 2 }, "Q", "B", opts)).toEqual({
			error: "Couldn't find this card in its note anymore.",
		});
	});
});
