// Print the SHA-256 of each model-call log's rows as omp's own reader returns them: a converted log
// (rows that point into model-calls.pieces) hashes the same as the rows it replaced, so equal hashes
// before and after `omp gc` prove gc kept every row. Rows are hashed with a "\n" after each, on both
// sides, so a missing final newline or a row already converted earlier hashes the same before and after.
// usage: bun hash-model-call-rows.ts < NUL-separated log paths
// prints "<sha256>\t<path>" per log, or "unreadable\t<path>" when the reader fails on it.
import { readModelCallLog } from "../../../../packages/coding-agent/src/session/model-call-pieces";

const files = (await Bun.stdin.text()).split("\0").filter(Boolean);
for (const file of files) {
	const hasher = new Bun.CryptoHasher("sha256");
	let digest: string;
	try {
		for await (const row of readModelCallLog(file)) hasher.update(`${row}\n`);
		digest = hasher.digest("hex");
	} catch {
		digest = "unreadable";
	}
	process.stdout.write(`${digest}\t${file}\n`);
}
