// Writes a helper's entries in the session's shared clean record, in a thread
// of its own (the RecordWriter of repl-jupyter-helper.js, for LFortran, and the
// LeanRecordWriter of repl-lean-helper.js start it). A write takes the record's
// lock, waiting for another writer if it must, and fsyncs: here that blocks only
// this thread, never the helper's protocol reader. Given the record directory's
// key the session bound (`rootKey`), it writes only while the directory is still
// that one, so a directory that has gone or been replaced isn't made again.
import { parentPort } from "node:worker_threads";
import { upsertReplSessionRecordEntry } from "./repl-session-record.js";

parentPort.on("message", ({ seq, recordId, identity, root, rootKey, entry }) => {
	try {
		// The key is checked before the record's lock is taken and again once it's held.
		upsertReplSessionRecordEntry(recordId, identity, entry, { root, origin: "pi-repl", ...(rootKey !== undefined ? { rootKey } : {}) });
		parentPort.postMessage({ seq, ok: true });
	} catch (error) {
		parentPort.postMessage({ seq, ok: false, error: error instanceof Error ? error.message : String(error) });
	}
});
