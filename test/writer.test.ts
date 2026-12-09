/**
 * Tests for the findings writer's content selection.
 *
 * The writer decides what a later session will find, and the measurements that
 * shaped it are in scripts/measure-concrete.mjs and scripts/measure-policy.mjs.
 * These tests pin the three decisions that came out of them, so a later edit
 * cannot quietly undo one: the request is folded into a finding rather than
 * stored as its own row, narration is rejected, and a bullet with no concrete
 * hook is dropped.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildLearningsBlock } from "../extensions/engram-writer.ts";

const REQUEST = "почему deploy-web.sh падал с 404 после выкладки";

test("the request is folded into a finding instead of its own bullet", () => {
	const block = buildLearningsBlock(
		"Решил: переписал deploy-web.sh, теперь он проверяет dist перед scp и падает с кодом 2 при пустом каталоге. Проверил на проде — выкладка прошла, 404 больше нет.",
		REQUEST,
	);
	assert.ok(block);
	const bullets = block.split("\n").filter((line) => line.startsWith("- "));
	// The words must survive: without them a terse finding is unfindable from a
	// vague prompt (top-1 0.07 on 43 real turns). But they must not occupy a row
	// of their own — Engram saves each bullet as one observation, and such a row
	// only restates the question.
	assert.equal(
		bullets.some((b) => /^- Запрос:/u.test(b)),
		false,
		"a standalone request bullet came back",
	);
	assert.match(block, /\(запрос: почему deploy-web\.sh/u);
});

test("mid-turn narration is not a finding", () => {
	// \b is ASCII-only in JavaScript, so the original verb list never matched
	// Cyrillic and every one of these was stored as a finding.
	const narration = "Проверяю CLI на временном каталоге. Смотрю формат ADR зоны и приступаю к коду.";
	const block = buildLearningsBlock(narration, "начнем с параллельной работы");
	assert.equal(block, null, "narration was accepted as a finding");
});

test("a bullet with no concrete hook is dropped", () => {
	const block = buildLearningsBlock(
		[
			"Понял, продолжаем в этом столе, экспериментом.",
			"Честный вывод: я назвал лимит причиной задержки, не проверив это по существу.",
			"Гейт префетча краснел из-за скрипта scripts/prefetch-gate.sh, строка 44.",
			"Починил: в scripts/prefetch-gate.sh заменил сравнение окна на calendar.timegm, тест зелёный.",
		].join("\n\n"),
		undefined,
	);
	assert.ok(block);
	const bullets = block.split("\n").filter((line) => line.startsWith("- "));
	// Only the sentences naming a path survive; the other two describe the
	// dialogue and add rows that match a later question lexically while
	// answering nothing.
	assert.equal(bullets.length, 2, `expected two bullets, got ${bullets.length}`);
	assert.ok(
		bullets.every((b) => /scripts\/prefetch-gate\.sh/u.test(b)),
		`a bullet without a concrete hook survived: ${bullets.join(" | ")}`,
	);
});
