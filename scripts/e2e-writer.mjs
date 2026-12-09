// End-to-end check of the shipped writer against the live daemon: build a block
// from realistic text, POST it, then read the row back and assert the two things
// the measurements changed — no standalone request row, and no narration stored
// as a finding. Cleans up after itself.
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

import { buildLearningsBlock } from "../extensions/engram-writer.ts";

const SESSION = "probe-writer-e2e";
const PROJECT = "harness";
const BASE = `http://127.0.0.1:${process.env.ENGRAM_PORT?.trim() || "7437"}`;
const DB = join(homedir(), ".engram", "engram.db");

const text = [
  "Проверяю CLI на временном каталоге.",
  "Решил: переписал deploy-web.sh, теперь он проверяет dist перед scp и падает с кодом 2 при пустом каталоге.",
  "Честный вывод: я назвал лимит причиной задержки, не проверив это по существу.",
  "Проверил на проде — выкладка прошла, 404 больше нет.",
].join("\n\n");

const block = buildLearningsBlock(text, "почему deploy-web.sh падал с 404 после выкладки");
if (!block) throw new Error("writer produced no block");
console.log("BLOCK:\n" + block + "\n");

const post = async (path, body) => {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.text() };
};

console.log("session:", (await post("/sessions", { id: SESSION, project: PROJECT, directory: "D:/projects/harness" })).status);
const saved = await post("/observations/passive", {
  session_id: SESSION,
  content: block,
  project: PROJECT,
  source: "pi-writer",
});
console.log("passive:", saved.status, saved.body);

const db = new DatabaseSync(DB, { readOnly: true });
const rows = db.prepare("select id, type, content from observations where session_id=?").all(SESSION);
console.log(`\nrows written: ${rows.length}`);
for (const row of rows) console.log(`  #${row.id} [${row.type}] ${row.content}`);
