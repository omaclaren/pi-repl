// The helper process of pi-repl's shared Lean session (design: context/lean-runtime/proposal-lean-runtime.md).
// It runs leanprover-community/repl as its own child, in the Lean project's root, with the environment
// `lake env` gives, and serves local clients (Pi, agent-repl, /repl commands) over a private Unix socket with
// JSON lines, as LFortran's helper does. It runs one cell at a time, each from the environment of the last
// cell Lean reported no error for, writes every cell's entry in the session's shared clean record, and prints
// a readable transcript in its own tmux pane, which is the session's only window.
//
//   PI_REPL_LEAN_OWNER=<32 hex> node repl-lean-helper.js --dir DIR --project ROOT --repl /abs/repl --lake /abs/lake [--await-setup] [--import Module]...
//
// With --await-setup, it claims DIR and listens, then waits for its starter to write DIR/record.json, which
// says where the session's record is or why it has none, before it loads anything.
//
// DIR is new for each launch, and the helper claims it before anything else. It holds h.sock, ready.json,
// kernel.log (the REPL's stderr), helper.pid, kernel.pid (the REPL's PID), and record.json, which the starter
// writes: where the session's shared clean record is. The files are named as LFortran's helper's are, so the
// session directory's removal knows them. The helper runs until it is signalled, and stays up after the REPL
// ends, to report.

import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, constants, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { HELPER_FILES, HelperRequestError, LineReader, RECORD_FILE, checkPrivateDirectory, readPrivateFile } from "./repl-jupyter-helper.js";
import { REPL_SESSION_RECORD_MAX_CODE_CHARS, REPL_SESSION_RECORD_MAX_OUTPUT_CHARS, isValidReplSessionRecordId, isValidReplSessionRecordRootKey, recordEntryKey } from "./repl-session-record.js";

export const LEAN_HELPER_PROTOCOL_VERSION = 1;
export const LEAN_OWNER_ENV = "PI_REPL_LEAN_OWNER";
// kernel.log and kernel.pid are the REPL's.
export const LEAN_HELPER_FILES = Object.freeze({ socket: HELPER_FILES.socket, ready: HELPER_FILES.ready, replLog: HELPER_FILES.kernelLog, pid: HELPER_FILES.pid, replPid: HELPER_FILES.kernelPid });
export { RECORD_FILE };

const HEX_ID = /^[0-9a-f]{32}$/;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const RECORD_REQUEST_ID = /^[^\r\n\0]{1,300}$/;
const RECORD_MODES = new Set(["agent", "raw", "literate"]);
// A Lean module name: dotted components of letters, digits, `_`, `'`, `!` and `?`, not starting with a digit.
const MODULE_NAME = /^[\p{L}_][\p{L}\p{N}_'!?]*(?:\.[\p{L}_][\p{L}\p{N}_'!?]*)*$/u;
const MAX_IMPORTS = 64;
const MAX_REQUEST_LINE_BYTES = 4 * 1024 * 1024;
// Cells and their output are kept whole in the shared record, which holds this much of each.
const MAX_CODE_CHARS = REPL_SESSION_RECORD_MAX_CODE_CHARS;
const MAX_OUTPUT_CHARS = REPL_SESSION_RECORD_MAX_OUTPUT_CHARS;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_DIAGNOSIS_CHARS = 4000;
const MAX_WAIT_MS = 10 * 60 * 1000;
const RETAIN_EXECUTIONS = 200;
// Every submission ID is remembered for the REPL's lifetime, so that none runs twice; a session takes this many.
const MAX_SUBMISSIONS = 100_000;
// Cells are refused, not queued, while this much of the record is still to be written.
const MAX_RECORD_BACKLOG = Object.freeze({ entries: 64, bytes: 16 * 1024 * 1024 });
const MAX_CONNECTIONS = 64;
const MAX_REQUESTS_IN_FLIGHT = 8;
const MAX_CLIENT_BACKLOG_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_LINES = 80;
const RECORD_WORKER = new URL("./repl-record-worker.js", import.meta.url);

const randomId = () => randomBytes(16).toString("hex");
const hash = (text) => createHash("sha256").update(text).digest("hex");
const entryBytes = (entry) => 2 * ((entry.code?.length ?? 0) + (entry.output?.length ?? 0)) + 512;
const present = (path) => {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		return error?.code !== "ENOENT";
	}
};

/** Whether `name` is a Lean module name a header can import. */
export function validLeanModuleName(name) {
	return typeof name === "string" && name.length <= 200 && MODULE_NAME.test(name);
}

/** The `import` lines for these modules: an empty header for none. */
export function leanImportHeader(imports) {
	return imports.map((name) => `import ${name}`).join("\n");
}

/** Whether a cell starts with an import, which Lean allows only in a session's header. */
export function startsWithImport(code) {
	let rest = String(code);
	for (;;) {
		const trimmed = rest.replace(/^\s+/, "");
		if (trimmed.startsWith("--")) {
			const end = trimmed.indexOf("\n");
			rest = end < 0 ? "" : trimmed.slice(end + 1);
		} else if (trimmed.startsWith("/-")) {
			const end = trimmed.indexOf("-/");
			rest = end < 0 ? "" : trimmed.slice(end + 2);
		} else {
			return /^import(?![\p{L}\p{N}_'!?])/u.test(trimmed);
		}
	}
}

const SEVERITIES = new Set(["trace", "info", "warning", "error"]);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * What's wrong with a REPL reply, or null if it's one the REPL gives: an error, `{ message }`, or a command's
 * response, with its environment (a natural number), and its messages and sorries if any, as
 * leanprover-community/repl's REPL/JSON.lean defines them.
 */
export function leanReplyProblem(reply) {
	if (!isObject(reply)) return "it isn't a JSON object";
	if ("message" in reply) return typeof reply.message === "string" ? null : "its message isn't text";
	if (!Number.isSafeInteger(reply.env) || reply.env < 0) return "it names no environment";
	if ("messages" in reply) {
		if (!Array.isArray(reply.messages)) return "its messages aren't a list";
		if (!reply.messages.every((message) => isObject(message) && isObject(message.pos) && SEVERITIES.has(message.severity) && typeof message.data === "string")) return "one of its messages isn't a message Lean gives";
	}
	if ("sorries" in reply) {
		if (!Array.isArray(reply.sorries)) return "its sorries aren't a list";
		// The REPL leaves out a sorry's position when Lean gives it none.
		if (!reply.sorries.every((entry) => isObject(entry) && (!("pos" in entry) || isObject(entry.pos)) && typeof entry.goal === "string")) return "one of its sorries isn't one Lean gives";
	}
	return null;
}

const position = (pos) => ({ line: Number.isSafeInteger(pos?.line) ? pos.line : 0, column: Number.isSafeInteger(pos?.column) ? pos.column : 0 });
const indent = (text) => String(text).split("\n").map((line) => `  ${line}`).join("\n");

/** Text cut to `max` characters, keeping its start and end, with how much was cut in between. */
function clip(text, max) {
	if (text.length <= max) return text;
	const marker = (cut) => `\n… ${cut} characters cut here …\n`;
	const room = Math.max(0, max - marker(text.length).length);
	const head = text.slice(0, Math.ceil(room / 2));
	const tail = text.slice(text.length - Math.floor(room / 2));
	return `${head}${marker(text.length - head.length - tail.length)}${tail}`;
}

/**
 * A REPL reply as text: its messages and the goal at each `sorry`, in the order of their positions in the
 * cell, and what was kept. `{ text, errors, kept }`: `kept` is whether the session moves on to the reply's
 * environment, which it does only when Lean reported no error.
 */
export function renderLeanReply(reply) {
	if (!reply || typeof reply !== "object" || Array.isArray(reply)) return { text: "[The REPL's reply wasn't an object.]", errors: 1, kept: false };
	if (typeof reply.message === "string") {
		return { text: `error: ${reply.message}\n[The REPL refused the cell, so nothing from it was kept; the session is as it was before it.]`, errors: 1, kept: false };
	}
	const items = [];
	let errors = 0;
	let sorry = false;
	for (const message of Array.isArray(reply.messages) ? reply.messages : []) {
		const at = position(message?.pos);
		const severity = SEVERITIES.has(message?.severity) ? message.severity : "info";
		const data = typeof message?.data === "string" ? message.data : JSON.stringify(message?.data ?? "");
		if (severity === "error") errors += 1;
		if (severity === "warning" && /\bsorry\b/.test(data)) sorry = true;
		const [first, ...rest] = data.split("\n");
		items.push({ at, order: 0, text: `${at.line}:${at.column} ${severity}: ${first}${rest.length ? `\n${indent(rest.join("\n"))}` : ""}` });
	}
	for (const entry of Array.isArray(reply.sorries) ? reply.sorries : []) {
		sorry = true;
		const state = Number.isSafeInteger(entry?.proofState) ? ` (proof state ${entry.proofState})` : "";
		const goal = `goal${state}:\n${indent(typeof entry?.goal === "string" ? entry.goal : "")}`;
		// A sorry Lean gave no position comes last, without one.
		if (!isObject(entry?.pos)) {
			items.push({ at: { line: Number.MAX_SAFE_INTEGER, column: 0 }, order: 1, text: goal });
			continue;
		}
		const at = position(entry.pos);
		items.push({ at, order: 1, text: `${at.line}:${at.column} ${goal}` });
	}
	items.sort((a, b) => a.at.line - b.at.line || a.at.column - b.at.column || a.order - b.order);
	const kept = errors === 0 && Number.isSafeInteger(reply.env);
	const lines = items.length ? items.map((item) => item.text) : ["(no messages)"];
	if (errors > 0) {
		lines.push(`[Lean reported ${errors === 1 ? "an error" : `${errors} errors`}, so nothing from this cell was kept: the session is as it was before it. What an #eval did outside Lean, such as writing a file, isn't undone.]`);
	} else if (sorry) {
		lines.push("[Kept, with `sorry`: what uses it is unproved.]");
	}
	return { text: lines.join("\n"), errors, kept };
}

/**
 * The environment Lake runs in: without what would make it use another Lean than the toolchain it belongs
 * to (LAKE_OVERRIDE_LEAN makes it look for `lean` on PATH, which can be elan's proxy) or make elan choose
 * another toolchain (ELAN_TOOLCHAIN).
 */
export function lakeProcessEnv(env = process.env) {
	const clean = { ...env };
	delete clean.LAKE_OVERRIDE_LEAN;
	delete clean.ELAN_TOOLCHAIN;
	// Nor git's that choose another repository than a package's own: those git itself clears when it moves
	// to another repository (`git rev-parse --local-env-vars`), but not the configuration ones, and
	// GIT_NAMESPACE. Settings that restrict git, such as GIT_TERMINAL_PROMPT and GIT_ALLOW_PROTOCOL, are kept.
	for (const name of GIT_REPOSITORY_SELECTORS) delete clean[name];
	return clean;
}

const GIT_REPOSITORY_SELECTORS = Object.freeze([
	"GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_NAMESPACE",
]);

/** How a command ended, from execFile's error: its exit code, its signal, or its timeout. */
const howItEnded = (error) => (error.killed ? "it was stopped after its time limit" : Number.isSafeInteger(error.code) ? `exit code ${error.code}` : error.signal ? `signal ${error.signal}` : "it couldn't be run");

/**
 * The environment `lake env` gives in the project, as JSON from a short Node run under it, so that no value
 * is misread; the REPL then runs with it directly, and Lake never stays in the process tree.
 */
export function lakeEnvironment({ lake, project, nodePath = process.execPath, timeoutMs = 120_000 }) {
	return new Promise((resolve, reject) => {
		execFile(lake, ["env", nodePath, "-e", "process.stdout.write(JSON.stringify(process.env))"], { cwd: project, env: lakeProcessEnv(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			// What Lake said stays in the helper's window: it can quote a manifest, or a git remote's URL.
			if (error) return reject(Object.assign(new Error(`\`lake env\` failed in ${project} (${howItEnded(error)}); run \`lake env true\` there to see why.`), { detail: String(stderr).trim() }));
			try {
				const env = JSON.parse(stdout);
				if (!env || typeof env !== "object" || typeof env.LEAN_PATH !== "string") throw new Error("it gave no LEAN_PATH");
				resolve(env);
			} catch (parse) {
				// Not the parser's message, which can quote the environment.
				reject(new Error(`\`lake env\` in ${project} didn't give an environment${parse instanceof SyntaxError ? "" : `: ${parse.message}`}.`));
			}
		});
	});
}

/** Lean's own account of a header that didn't load: `lake env lean --stdin` on it, in the project. */
export function diagnoseLeanImports({ lake, project, header, timeoutMs = 300_000 }) {
	return new Promise((resolve) => {
		// Lean's own messages, on its stdout; what Lake logs, on stderr, can quote a git remote's URL.
		const child = execFile(lake, ["env", "lean", "--stdin"], { cwd: project, env: lakeProcessEnv(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
			const said = String(stdout).trim();
			resolve(said ? clip(said, MAX_DIAGNOSIS_CHARS) : error ? `\`lake env lean\` failed (${howItEnded(error)}) without a message from Lean; run \`lake env lean\` there with the imports to see why.` : "Lean reported no error for the header by itself.");
		});
		child.stdin.on("error", () => {});
		child.stdin.end(`${header}\n`);
	});
}

/**
 * DIR/record.json for this launch: { recordId, root, rootKey, identity }, where `rootKey` is the record
 * directory's key the session bound when it started; or { off: why } when its starter couldn't set up a
 * record. Throws why it can't be used.
 */
export function readLeanRecordFile(path, owner) {
	const read = JSON.parse(readPrivateFile(path, 64 * 1024));
	if (read?.recording === false) {
		if (read.owner !== owner) throw new Error("it was written for another launch");
		return { off: typeof read.reason === "string" && read.reason ? read.reason.slice(0, 300) : "the session's shared record couldn't be set up" };
	}
	const identity = read?.identity;
	if (!isValidReplSessionRecordId(read?.recordId) || typeof read.root !== "string" || !read.root.startsWith("/") || !isValidReplSessionRecordRootKey(read.rootKey)
		|| !identity || typeof identity.sessionName !== "string" || !/^\$\d+$/.test(identity.tmuxSessionId) || !Number.isSafeInteger(identity.tmuxSessionCreatedAt)) {
		throw new Error("it doesn't name a usable shared record");
	}
	if (read.owner !== owner) throw new Error("it was written for another launch");
	return { recordId: read.recordId, root: read.root, rootKey: read.rootKey, identity: { sessionName: identity.sessionName, tmuxSessionId: identity.tmuxSessionId, tmuxSessionCreatedAt: identity.tmuxSessionCreatedAt, runtime: "lean" } };
}

/**
 * Writes the shared clean record's entries for the helper's cells, as record.json says where: `sent` when a
 * cell starts, then `captured` or, when its outcome is unknown, `error`. Each write takes the record's lock
 * and fsyncs, in a thread of its own (repl-record-worker.js), one at a time, and only while the record
 * directory is the one the session bound; a settled entry is never changed back. A settled entry's `done`
 * is told whether it was written. A failed write becomes a warning, once until a write succeeds again.
 */
export class LeanRecordWriter {
	constructor(path, { owner, warn, workerUrl = RECORD_WORKER }) {
		Object.assign(this, { path, owner, warn, workerUrl });
		this.pending = new Map();
		this.pendingBytes = 0;
		this.settled = new Set();
		this.failing = false;
		this.config = undefined;
		// Why there's no record to write to, if there's a reason to give.
		this.offReason = null;
		this.worker = null;
		this.inFlight = null;
		this.seq = 0;
		this.idle = [];
		this.closed = false;
	}

	target() {
		if (this.config !== undefined) return this.config;
		let config = null;
		try {
			config = readLeanRecordFile(this.path, this.owner);
			if (config?.off) {
				this.offReason = config.off;
				config = null;
			}
		} catch (error) {
			if (error?.code !== "ENOENT") {
				this.offReason = `record.json can't be used (${error.message})`;
				this.warn(`${this.offReason}, so cells aren't recorded.`);
			}
		}
		this.config = config;
		return config;
	}

	/** Whether the entries waiting to be written are at least `entries`, or about `bytes`. */
	behind({ entries, bytes }) {
		return this.pending.size + (this.inFlight ? 1 : 0) >= entries || this.pendingBytes >= bytes;
	}

	queue(execution, done) {
		const key = execution.recordKey;
		if (!this.target()) {
			done?.(false, this.offReason ?? "the session has no shared record");
			return;
		}
		if (this.settled.has(key)) return;
		const settled = execution.state !== "running";
		if (settled) this.settled.add(key);
		const replaced = this.pending.get(key);
		if (replaced) this.pendingBytes -= entryBytes(replaced.entry);
		const entry = {
			id: `pi-repl:${key}`,
			requestId: execution.recordRequestId,
			origin: "pi-repl",
			label: execution.label || "Lean cell",
			mode: execution.mode,
			code: execution.code,
			status: !settled ? "sent" : execution.state === "completed" ? "captured" : "error",
			output: settled ? execution.output : "",
			createdAt: execution.submittedAt,
			completedAt: settled ? execution.settledAt : null,
		};
		this.pending.set(key, { entry, done });
		this.pendingBytes += entryBytes(entry);
		this.pump();
	}

	pump() {
		if (this.inFlight || !this.pending.size) {
			if (!this.inFlight) this.wake();
			return;
		}
		const [key, item] = this.pending.entries().next().value;
		this.pending.delete(key);
		this.pendingBytes -= entryBytes(item.entry);
		try {
			this.worker ??= this.startWorker();
		} catch (error) {
			this.failed(error.message);
			this.dropAll(error.message, [item]);
			return;
		}
		this.inFlight = { seq: ++this.seq, done: item.done };
		const { recordId, identity, root, rootKey } = this.config;
		this.worker.postMessage({ seq: this.inFlight.seq, recordId, identity, root, rootKey, entry: item.entry });
	}

	/** Gives up on every entry still to be written, telling each settled one's `done`. */
	dropAll(reason, extra = []) {
		const items = [...extra, ...this.pending.values()];
		this.pending.clear();
		this.pendingBytes = 0;
		for (const item of items) item.done?.(false, reason);
		this.wake();
	}

	startWorker() {
		const worker = new Worker(this.workerUrl);
		worker.on("message", ({ seq, ok, error }) => {
			if (seq !== this.inFlight?.seq) return;
			const { done } = this.inFlight;
			this.inFlight = null;
			if (ok) this.failing = false;
			else this.failed(error);
			done?.(ok, error);
			this.pump();
		});
		worker.on("error", (error) => this.lost(error.message));
		worker.on("exit", (code) => { if (this.worker === worker && !this.closed) this.lost(`it exited (${code})`); });
		worker.unref();
		return worker;
	}

	failed(reason) {
		if (!this.failing) this.warn(`the shared record couldn't be written (${reason}); this cell's entry may be missing or out of date.`);
		this.failing = true;
	}

	lost(reason) {
		this.failed(`its writer stopped: ${reason}`);
		const inFlight = this.inFlight;
		this.worker = null;
		this.inFlight = null;
		this.config = null;
		this.offReason = `the record's writer stopped (${reason})`;
		this.dropAll(this.offReason, inFlight ? [inFlight] : []);
	}

	wake() {
		for (const resolve of this.idle.splice(0)) resolve();
	}

	drain(ms) {
		if (!this.inFlight && !this.pending.size) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			this.idle.push(() => { clearTimeout(timer); resolve(); });
		});
	}

	async close(ms) {
		await this.drain(ms);
		this.closed = true;
		await this.worker?.terminate().catch(() => {});
		this.worker = null;
	}
}

/** A reply that can't be read: the cell's outcome is unknown, and so is the REPL's state. */
class ReplyError extends Error {
	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

/**
 * The helper for one Lean session. Usable in-process for tests: `environment()` gives the REPL's
 * environment (by default from `lake env`), `diagnose(header)` Lean's account of a header that didn't load,
 * and `print(text)` writes the transcript.
 */
export class LeanHelper extends EventEmitter {
	constructor({
		dir, project, repl, lake, imports = [], launchId = randomId(), replArgs = [], nodePath = process.execPath,
		environment, diagnose, log = () => {}, print = (text) => process.stdout.write(text),
		maxReplyBytes = MAX_REPLY_BYTES, killTimeoutMs = 2000, maxSubmissions = MAX_SUBMISSIONS, recordBacklog = MAX_RECORD_BACKLOG,
		awaitSetup = false, setupTimeoutMs = 120_000,
	}) {
		super();
		if (!HEX_ID.test(launchId)) throw new Error("launchId must be 32 hex characters");
		if (!Array.isArray(imports) || imports.length > MAX_IMPORTS || !imports.every(validLeanModuleName)) throw new Error("imports must be Lean module names");
		Object.assign(this, { dir, project, repl, lake, imports: [...imports], launchId, replArgs, nodePath, log, print, maxReplyBytes, killTimeoutMs, maxSubmissions, recordBacklog, awaitSetup, setupTimeoutMs });
		this.environment = environment ?? (() => lakeEnvironment({ lake, project, nodePath }));
		this.diagnose = diagnose ?? ((header) => diagnoseLeanImports({ lake, project, header }));
		this.lifetimeId = randomId();
		this.state = "starting";
		this.reason = null;
		// Whether this launch has claimed DIR: until then, nothing is written there.
		this.claimed = false;
		this.child = null;
		this.replExit = null;
		this.env = null;
		this.current = null;
		this.executions = new Map();
		this.bySubmission = new Map();
		this.recordKeys = new Set();
		this.cells = 0;
		this.warnings = [];
		this.server = null;
		this.connections = new Set();
		this.pending = null;
		this.decoder = new StringDecoder("utf8");
		this.text = "";
		this.bytes = 0;
		this.discarding = false;
		this.logFd = null;
		this.logBytes = 0;
		this.records = new LeanRecordWriter(join(dir, RECORD_FILE), { owner: launchId, warn: (message) => this.warn(message) });
	}

	start() {
		this.started ??= this.run();
		return this.started;
	}

	async run() {
		checkPrivateDirectory(this.dir);
		this.claim();
		this.say(`pi-repl Lean session\nProject: ${this.project}\nImports: ${this.imports.length ? this.imports.join(", ") : "none"}\nThis window shows the session's cells; send them with /repl send lean, agent-repl send lean or agent-repl-lean.\n`);
		await this.listen();
		if (this.awaitSetup) {
			// The starter writes record.json once it has set the session up, however long its caller waits.
			const deadline = Date.now() + this.setupTimeoutMs;
			while (this.state === "starting" && !present(join(this.dir, RECORD_FILE)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
			if (this.state !== "starting") return undefined;
			if (!present(join(this.dir, RECORD_FILE))) return this.fail("The start that made this session didn't finish setting it up, so nothing was loaded. Stop it with /repl stop lean, and start it again.");
		}
		this.state = "loading";
		this.emit("state", this.state);
		let env;
		try {
			env = await this.environment();
		} catch (error) {
			if (error?.detail) this.say(`Lake said:\n${clip(error.detail, MAX_DIAGNOSIS_CHARS)}\n`);
			return this.fail(error.message);
		}
		if (this.state !== "loading") return undefined;
		this.spawnRepl(env);
		this.say(`Loading ${this.imports.length ? this.imports.join(", ") : "Lean's prelude"}…\n`);
		const header = leanImportHeader(this.imports);
		let base;
		try {
			const loaded = await this.request({ cmd: header });
			const rendered = renderLeanReply(loaded);
			if (!rendered.kept) return this.fail(`Lean refused the imports:\n${rendered.text}`);
			base = loaded.env;
			// The REPL reports a header that didn't load by giving an empty environment and no error.
			const check = await this.request({ cmd: "#check Nat", env: base });
			if (!renderLeanReply(check).kept) {
				const said = await this.diagnose(header);
				return this.fail(`The imports didn't load (${this.imports.join(", ") || "Lean's prelude"}). Lean says:\n${said}`);
			}
		} catch (error) {
			if (this.state !== "loading") return undefined;
			return this.fail(`The REPL failed while loading the imports: ${error.message}`);
		}
		if (this.state !== "loading") return undefined;
		this.env = base;
		this.state = "ready";
		this.publishReady({ state: "ready" });
		this.say("Ready.\n");
		this.emit("state", this.state);
		return undefined;
	}

	/**
	 * DIR must be new: none of the helper's files there. The REPL's log, made exclusively, is this launch's
	 * claim; a second helper given the same DIR stops before it changes anything, ready.json included.
	 */
	claim() {
		for (const name of Object.values(LEAN_HELPER_FILES)) {
			if (present(join(this.dir, name))) throw new Error(`${this.dir} isn't a new session directory: ${name} exists.`);
		}
		const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
		try {
			this.logFd = openSync(join(this.dir, LEAN_HELPER_FILES.replLog), flags | constants.O_APPEND, 0o600);
		} catch (error) {
			if (error?.code === "EEXIST") throw new Error(`${this.dir} isn't a new session directory: another helper claimed it.`);
			throw error;
		}
		this.claimed = true;
		const fd = openSync(join(this.dir, LEAN_HELPER_FILES.pid), flags, 0o600);
		try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
	}

	spawnRepl(env) {
		const child = spawn(this.repl, this.replArgs, { cwd: this.project, stdio: ["pipe", "pipe", "pipe"], env: { ...env, [LEAN_OWNER_ENV]: this.launchId } });
		this.child = child;
		if (Number.isSafeInteger(child.pid)) {
			const fd = openSync(join(this.dir, LEAN_HELPER_FILES.replPid), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			try { writeSync(fd, `${child.pid}\n`); } finally { closeSync(fd); }
		}
		child.stdin.on("error", () => {});
		child.stdout.on("data", (chunk) => this.receive(chunk));
		child.stderr.on("data", (chunk) => this.appendLog(chunk));
		child.on("error", (error) => this.replEnded({ error: error.message }));
		child.on("exit", (code, signal) => this.replEnded({ code, signal }));
	}

	appendLog(chunk) {
		if (this.logFd === null || this.logBytes >= MAX_LOG_BYTES) return;
		const part = chunk.subarray(0, MAX_LOG_BYTES - this.logBytes);
		try {
			writeSync(this.logFd, part);
			this.logBytes += part.length;
		} catch {}
	}

	/** Sends one request to the REPL and resolves with its reply; one at a time. */
	request(payload) {
		if (!this.child || this.replExit) return Promise.reject(new ReplyError("ended", "the REPL isn't running"));
		if (this.discarding) return Promise.reject(new ReplyError("malformed", "the REPL's replies can't be read any more"));
		if (this.pending) return Promise.reject(new Error("a request is already waiting for the REPL"));
		return new Promise((resolve, reject) => {
			this.pending = { resolve, reject };
			// JSON.stringify, never raw text: the REPL exits on JSON it can't parse.
			this.child.stdin.write(`${JSON.stringify(payload)}\n\n`);
		});
	}

	/**
	 * The REPL's stdout: replies are JSON, perhaps over several lines, each ended by a blank line. Every reply
	 * is held to `maxReplyBytes` however it arrives, in one read or many, before anything parses it.
	 */
	receive(chunk) {
		if (this.discarding) return;
		this.bytes += chunk.length;
		this.text += this.decoder.write(chunk);
		for (;;) {
			const start = this.text.search(/\S/);
			if (start < 0) {
				this.text = "";
				this.bytes = 0;
				this.scanned = 0;
				return;
			}
			// Where the last read left off, less one character, in case it ended between the two newlines.
			const end = this.text.indexOf("\n\n", Math.max(start, (this.scanned ?? 0) - 1));
			if (end < 0) {
				this.scanned = this.text.length;
				break;
			}
			const frame = this.text.slice(start, end);
			this.text = this.text.slice(end + 2);
			this.bytes = Buffer.byteLength(this.text);
			this.scanned = 0;
			if (Buffer.byteLength(frame) > this.maxReplyBytes) return this.oversized();
			this.deliver(frame);
			if (this.discarding) return;
		}
		if (this.bytes > this.maxReplyBytes) this.oversized();
	}

	oversized() {
		const size = this.maxReplyBytes >= 1024 * 1024 ? `${Math.round(this.maxReplyBytes / 1024 / 1024)} MiB` : `${Math.round(this.maxReplyBytes / 1024)} KiB`;
		this.broken(new ReplyError("oversized", `the REPL's reply was larger than ${size}`));
	}

	/**
	 * The REPL's output can't be followed any further, so nothing it writes is read again: what was waiting
	 * for it is told the outcome is unknown, and the session takes no more cells, whether or not one ran.
	 */
	broken(error) {
		this.discarding = true;
		this.text = "";
		const waiting = this.pending;
		this.settlePending(error);
		// A waiter says what follows: the cell's runner makes the session unusable, the start fails.
		if (waiting) return;
		if (this.state === "loading") this.fail(`The REPL failed while loading the imports: ${error.message}`);
		else this.unusable(error.message);
	}

	/** The REPL's state is unknown: the session takes no more cells. */
	unusable(message) {
		if (this.state !== "ready") return;
		this.state = "unusable";
		this.reason = `The REPL's state is unknown: ${message}. Stop the session and start it again.`;
		this.say(`\n${this.reason}\n`);
		this.publishReady({ state: this.state, reason: this.reason });
		this.emit("state", this.state);
	}

	deliver(frame) {
		let reply;
		try {
			reply = JSON.parse(frame);
		} catch {
			this.broken(new ReplyError("malformed", "the REPL's reply wasn't valid JSON"));
			return;
		}
		// A reply that isn't one the REPL gives can't be followed: what it says of errors and environments
		// can't be trusted.
		const problem = leanReplyProblem(reply);
		if (problem) {
			this.broken(new ReplyError("malformed", `the REPL's reply wasn't one it gives (${problem})`));
			return;
		}
		if (!this.pending) {
			this.warn("The REPL wrote a reply that no request was waiting for; it was ignored.");
			return;
		}
		const { resolve } = this.pending;
		this.pending = null;
		resolve(reply);
	}

	settlePending(error) {
		const pending = this.pending;
		this.pending = null;
		pending?.reject(error);
	}

	replEnded(exit) {
		if (this.replExit) return;
		this.replExit = exit;
		this.settlePending(new ReplyError("ended", `the REPL ended (${describeExit(exit)})`));
		if (this.state === "stopped" || this.state === "failed") return;
		if (this.state === "loading") return;
		this.state = "repl-exited";
		this.reason = `The REPL ended (${describeExit(exit)}); its environments are gone. Stop the session and start it again.`;
		this.say(`\n${this.reason}\n`);
		this.publishReady({ state: this.state, reason: this.reason });
		this.emit("state", this.state);
	}

	fail(reason) {
		if (this.state === "stopped") return undefined;
		this.state = "failed";
		this.reason = reason;
		this.say(`\nThe session couldn't start.\n${reason}\n`);
		// A DIR this launch hasn't claimed is someone else's, or not safe to write: ready.json isn't touched.
		if (this.claimed) this.publishReady({ state: "failed", reason });
		this.killRepl();
		this.emit("state", this.state);
		return undefined;
	}

	killRepl() {
		const child = this.child;
		if (!child || this.replExit) return;
		try { child.kill("SIGTERM"); } catch {}
		const timer = setTimeout(() => { if (!this.replExit) try { child.kill("SIGKILL"); } catch {} }, this.killTimeoutMs);
		timer.unref();
	}

	warn(message) {
		this.warnings.push({ at: Date.now(), message });
		if (this.warnings.length > 20) this.warnings.shift();
		this.log(message);
	}

	say(text) {
		try { this.print(text); } catch {}
	}

	publishReady(fields) {
		const marker = {
			protocol: LEAN_HELPER_PROTOCOL_VERSION, launchId: this.launchId, lifetimeId: this.lifetimeId, helperPid: process.pid,
			kernelPid: this.child?.pid ?? null, project: this.project, at: Date.now(), ...fields,
		};
		const temp = join(this.dir, `.ready-${randomBytes(6).toString("hex")}`);
		try {
			const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			try { writeSync(fd, `${JSON.stringify(marker)}\n`); } finally { closeSync(fd); }
			renameSync(temp, join(this.dir, LEAN_HELPER_FILES.ready));
		} catch (error) {
			try { unlinkSync(temp); } catch {}
			this.warn(`ready.json couldn't be written (${error.message}).`);
		}
	}

	listen() {
		return new Promise((resolve, reject) => {
			const server = net.createServer((socket) => this.serve(socket));
			server.maxConnections = MAX_CONNECTIONS;
			server.once("error", reject);
			const path = join(this.dir, LEAN_HELPER_FILES.socket);
			server.listen(path, () => {
				server.off("error", reject);
				try { chmodSync(path, 0o600); } catch (error) { reject(error); return; }
				server.on("error", (error) => this.warn(`The socket failed: ${error.message}`));
				this.server = server;
				resolve();
			});
		});
	}

	serve(socket) {
		const connection = { socket, inFlight: 0, closed: false, waiters: new Set() };
		this.connections.add(connection);
		const reader = new LineReader(MAX_REQUEST_LINE_BYTES);
		const send = (message) => {
			if (connection.closed) return;
			if (socket.writableLength > MAX_CLIENT_BACKLOG_BYTES) {
				socket.destroy();
				return;
			}
			socket.write(`${JSON.stringify(message)}\n`);
		};
		socket.on("data", (chunk) => {
			const { lines, overflow } = reader.push(chunk);
			for (const line of lines) {
				if (!line.trim()) continue;
				let request;
				try {
					request = JSON.parse(line);
				} catch {
					send({ id: null, ok: false, error: { code: "invalid-json", message: "The request wasn't valid JSON." } });
					continue;
				}
				const id = request && typeof request === "object" && (typeof request.id === "number" || typeof request.id === "string") ? request.id : null;
				if (!request || typeof request !== "object" || Array.isArray(request) || typeof request.op !== "string") {
					send({ id, ok: false, error: { code: "invalid-request", message: "A request is an object with an op." } });
					continue;
				}
				if (connection.inFlight >= MAX_REQUESTS_IN_FLIGHT) {
					send({ id, ok: false, error: { code: "too-many-requests", message: "Too many requests in flight on this connection." } });
					continue;
				}
				connection.inFlight += 1;
				Promise.resolve()
					.then(() => this.handle(request.op, request.params ?? {}, connection))
					.then((result) => { if (result !== null) send({ id, ok: true, result }); },
						(error) => send({ id, ok: false, error: error instanceof HelperRequestError ? { code: error.code, message: error.message, ...error.details } : { code: "internal", message: String(error?.message ?? error) } }))
					.finally(() => { connection.inFlight -= 1; });
			}
			if (overflow) {
				send({ id: null, ok: false, error: { code: "request-too-large", message: "The request was too large." } });
				socket.end();
			}
		});
		const close = () => {
			connection.closed = true;
			for (const cancel of connection.waiters) cancel();
			this.connections.delete(connection);
		};
		socket.on("close", close);
		socket.on("error", () => socket.destroy());
	}

	handle(op, params, connection) {
		switch (op) {
			case "hello": return { protocol: LEAN_HELPER_PROTOCOL_VERSION, launchId: this.launchId, lifetimeId: this.lifetimeId, state: this.state, reason: this.reason, helperPid: process.pid, replPid: this.child?.pid ?? null, project: this.project };
			case "status": return this.status();
			case "execute": return this.execute(params);
			case "wait": return this.wait(params, connection);
			case "lookup": return this.lookup(params);
			default: throw new HelperRequestError("unknown-op", `Unknown op ${String(op).slice(0, 40)}.`);
		}
	}

	status() {
		return {
			protocol: LEAN_HELPER_PROTOCOL_VERSION, launchId: this.launchId, lifetimeId: this.lifetimeId, state: this.state, reason: this.reason,
			project: this.project, imports: this.imports, helperPid: process.pid, replPid: this.child?.pid ?? null, replExit: this.replExit,
			cells: this.cells, current: this.current ? this.snapshot(this.current) : null, latest: this.latest ? this.snapshot(this.latest) : null,
			connections: this.connections.size, warnings: this.warnings.slice(-5),
		};
	}

	execute(params) {
		const { lifetimeId, submissionId, code, label = "", ownerKey = "", mode = "raw", requestId, project } = params ?? {};
		if (lifetimeId !== this.lifetimeId) throw new HelperRequestError("lifetime-changed", "The Lean session was started again since this client looked; nothing was sent.");
		if (project !== this.project) throw new HelperRequestError("wrong-project", `This Lean session belongs to ${this.project}; nothing was sent.`, { project: this.project });
		if (typeof submissionId !== "string" || !SUBMISSION_ID.test(submissionId)) throw new HelperRequestError("invalid-request", "Invalid submissionId.");
		if (typeof code !== "string") throw new HelperRequestError("invalid-request", "code must be a string.");
		if (!RECORD_MODES.has(mode)) throw new HelperRequestError("invalid-request", "Invalid mode.");
		if (requestId !== undefined && (typeof requestId !== "string" || !RECORD_REQUEST_ID.test(requestId))) throw new HelperRequestError("invalid-request", "Invalid requestId.");
		if (typeof label !== "string" || typeof ownerKey !== "string") throw new HelperRequestError("invalid-request", "label and ownerKey must be strings.");
		const codeHash = hash(code);
		const existing = this.bySubmission.get(submissionId);
		if (existing) {
			if (existing.codeHash !== codeHash) throw new HelperRequestError("submission-conflict", "That submissionId was used for other code; nothing was sent.");
			if (!this.executions.has(existing.executionId)) throw new HelperRequestError("expired", "That cell is no longer kept.");
			return this.snapshot(this.executions.get(existing.executionId));
		}
		if (this.state !== "ready") throw new HelperRequestError("not-accepting", stateMessage(this.state, this.reason), { state: this.state });
		if (this.current) throw new HelperRequestError("busy", "Another cell is running in the Lean session; nothing was sent.", { executionId: this.current.executionId });
		if (this.bySubmission.size >= this.maxSubmissions) throw new HelperRequestError("session-limit", `This Lean session has taken its limit of ${this.maxSubmissions} cells; nothing was sent. Stop it and start it again to go on.`);
		const recording = Boolean(this.records.target());
		if (recording && this.records.behind(this.recordBacklog)) throw new HelperRequestError("record-behind", "The shared record's writes are behind, so the cell wasn't sent; send it again shortly.");
		if (!code.trim()) throw new HelperRequestError("invalid-request", "The cell is empty; nothing was sent.");
		if (code.length > MAX_CODE_CHARS) throw new HelperRequestError("invalid-request", `The cell is longer than ${MAX_CODE_CHARS} characters, more than the shared record keeps; nothing was sent.`);
		if (startsWithImport(code)) throw new HelperRequestError("import-not-allowed", "Lean takes imports only at the start of a session: set PI_REPL_LEAN_IMPORTS and start the session again. Nothing was sent.");
		const recordRequestId = requestId ?? undefined;
		const executionId = randomId();
		const recordKey = recordRequestId === undefined ? `lean:${executionId}` : recordEntryKey(recordRequestId);
		if (this.recordKeys.has(recordKey)) throw new HelperRequestError("duplicate-request", "That requestId names another cell's record entry; nothing was sent.");
		const execution = {
			executionId, submissionId, codeHash, code, label: label.slice(0, 200), ownerKey: ownerKey.slice(0, 256), mode,
			recordRequestId: recordRequestId ?? `lean:${executionId}`, recordKey, cell: ++this.cells,
			state: "running", status: null, kept: null, envBefore: this.env, envAfter: null, output: "", reason: null,
			// The record entry: "pending" until its settled entry is written, then "written" or "failed"; "off" with no record.
			record: recording ? "pending" : "off", recordError: recording ? null : this.records.offReason,
			version: 1, submittedAt: Date.now(), settledAt: null, waiters: new Set(),
		};
		this.recordKeys.add(recordKey);
		this.bySubmission.set(submissionId, { executionId, codeHash });
		this.executions.set(executionId, execution);
		this.current = execution;
		this.latest = execution;
		this.retain();
		this.runCell(execution);
		return this.snapshot(execution);
	}

	async runCell(execution) {
		this.records.queue(execution);
		this.say(`\n── cell ${execution.cell}${execution.label ? ` · ${execution.label}` : ""} · ${new Date(execution.submittedAt).toLocaleTimeString()} ──\n${execution.code.replace(/\n?$/, "\n")}`);
		let reply;
		try {
			reply = await this.request({ cmd: execution.code, env: execution.envBefore });
		} catch (error) {
			if (error instanceof ReplyError && error.kind !== "ended") this.unusable(error.message);
			return this.settle(execution, { state: "unknown", status: "unknown", kept: false, output: `[Outcome unknown: ${error.message}. The session can't tell what the cell did; stop it and start it again.]`, reason: error.message });
		}
		const rendered = renderLeanReply(reply);
		if (!rendered.kept && rendered.errors === 0) {
			// No error and no environment: not a reply the session can go on from.
			this.state = "unusable";
			this.reason = "The REPL's reply named no environment. Stop the session and start it again.";
			this.publishReady({ state: this.state, reason: this.reason });
			this.emit("state", this.state);
			return this.settle(execution, { state: "unknown", status: "unknown", kept: false, output: `${rendered.text}\n[Outcome unknown: the reply named no environment.]`, reason: "no environment" });
		}
		if (rendered.kept) this.env = reply.env;
		return this.settle(execution, { state: "completed", status: rendered.kept ? "ok" : "error", kept: rendered.kept, envAfter: rendered.kept ? reply.env : execution.envBefore, output: clip(rendered.text, MAX_OUTPUT_CHARS) });
	}

	settle(execution, fields) {
		Object.assign(execution, fields, { settledAt: Date.now(), version: execution.version + 1 });
		if (this.current === execution) this.current = null;
		this.records.queue(execution, (ok, error) => this.recorded(execution, ok, error));
		const lines = execution.output.split("\n");
		this.say(`── output ──\n${lines.length > TRANSCRIPT_LINES ? `${lines.slice(0, TRANSCRIPT_LINES).join("\n")}\n… ${lines.length - TRANSCRIPT_LINES} more lines in the record …` : execution.output}\n`);
		for (const wake of execution.waiters) wake();
		execution.waiters.clear();
		this.emit("settled", execution.executionId);
	}

	/** The cell's settled entry was written, or wasn't: its waiters are told. */
	recorded(execution, ok, error) {
		if (execution.record !== "pending") return;
		execution.record = ok ? "written" : "failed";
		execution.recordError = ok ? null : String(error ?? "unknown").slice(0, 300);
		execution.version += 1;
		for (const wake of execution.waiters) wake();
		execution.waiters.clear();
	}

	retain() {
		while (this.executions.size > RETAIN_EXECUTIONS) {
			const [id, execution] = this.executions.entries().next().value;
			if (execution === this.current) break;
			this.executions.delete(id);
		}
	}

	snapshot(execution) {
		return {
			executionId: execution.executionId, submissionId: execution.submissionId, cell: execution.cell, label: execution.label, ownerKey: execution.ownerKey,
			state: execution.state, status: execution.status, kept: execution.kept, output: execution.output, reason: execution.reason,
			version: execution.version, submittedAt: execution.submittedAt, settledAt: execution.settledAt, recordRequestId: execution.recordRequestId,
			record: execution.record, recordError: execution.recordError,
		};
	}

	lookup(params) {
		const { executionId, submissionId } = params ?? {};
		const id = typeof executionId === "string" ? executionId : typeof submissionId === "string" ? this.bySubmission.get(submissionId)?.executionId : undefined;
		if (!id) throw new HelperRequestError("unknown-execution", "No such cell in this session.");
		const execution = this.executions.get(id);
		if (!execution) throw new HelperRequestError(this.bySubmission.size && [...this.bySubmission.values()].some((s) => s.executionId === id) ? "expired" : "unknown-execution", "That cell is no longer kept, or never was in this session.");
		return this.snapshot(execution);
	}

	wait(params, connection) {
		const { executionId, since = 0, timeoutMs = 30_000 } = params ?? {};
		if (typeof executionId !== "string" || !Number.isSafeInteger(since) || !Number.isFinite(timeoutMs)) throw new HelperRequestError("invalid-request", "wait takes an executionId, since and timeoutMs.");
		const execution = this.executions.get(executionId);
		if (!execution) throw new HelperRequestError("unknown-execution", "No such cell in this session.");
		// A settled cell is waited on until its record entry is written, or isn't.
		if (execution.version > since || (execution.state !== "running" && execution.record !== "pending")) return this.snapshot(execution);
		return new Promise((resolve) => {
			let timer;
			const done = (value) => {
				clearTimeout(timer);
				execution.waiters.delete(wake);
				connection.waiters.delete(cancel);
				resolve(value);
			};
			const wake = () => done(this.snapshot(execution));
			const cancel = () => done(null);
			timer = setTimeout(() => done({ ...this.snapshot(execution), timedOut: true }), Math.max(0, Math.min(timeoutMs, MAX_WAIT_MS)));
			execution.waiters.add(wake);
			connection.waiters.add(cancel);
		});
	}

	/** Stops serving, ends the REPL, and settles a running cell as unknown. */
	async stop() {
		if (this.state === "stopped") return;
		const running = this.current;
		this.state = "stopped";
		this.reason = "The helper was stopped.";
		this.killRepl();
		this.settlePending(new ReplyError("stopped", "the helper was stopped"));
		if (running && this.current === running) this.settle(running, { state: "unknown", status: "unknown", kept: false, output: "[Outcome unknown: the session was stopped while the cell ran.]", reason: "stopped" });
		for (const connection of this.connections) connection.socket.destroy();
		await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
		await this.records.close(1000);
		if (this.logFd !== null) try { closeSync(this.logFd); } catch {}
		this.logFd = null;
	}
}

function describeExit(exit) {
	if (!exit) return "unknown";
	if (exit.error) return exit.error;
	return exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
}

function stateMessage(state, reason) {
	if (state === "loading" || state === "starting") return "The Lean session is still loading its imports; nothing was sent. Check it with repl_status target='lean'.";
	return `${reason ?? `The Lean session isn't accepting cells (${state}).`} Nothing was sent.`;
}

async function main(argv) {
	const option = (name) => {
		const at = argv.indexOf(name);
		return at >= 0 ? argv[at + 1] : undefined;
	};
	const imports = argv.flatMap((value, i) => (argv[i - 1] === "--import" ? [value] : []));
	const dir = option("--dir");
	const project = option("--project");
	const repl = option("--repl");
	const lake = option("--lake");
	const owner = process.env[LEAN_OWNER_ENV];
	const awaitSetup = argv.includes("--await-setup");
	if (!dir || !project || !repl || !lake || !HEX_ID.test(owner ?? "") || !imports.every(validLeanModuleName)) {
		process.stderr.write(`usage: ${LEAN_OWNER_ENV}=<32 hex> repl-lean-helper.js --dir DIR --project ROOT --repl /abs/repl --lake /abs/lake [--await-setup] [--import Module]...\n`);
		process.exit(2);
	}
	const log = (line) => process.stderr.write(`pi-repl Lean helper: ${line}\n`);
	const helper = new LeanHelper({ dir, project, repl, lake, imports, launchId: owner, log, awaitSetup });
	let stopping = false;
	const shutdown = async (signal) => {
		if (stopping) return;
		stopping = true;
		log(`stopping (${signal})`);
		await helper.stop().catch(() => {});
		process.exit(0);
	};
	for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => shutdown(signal));
	try {
		await helper.start();
	} catch (error) {
		if (stopping) return;
		log(`failed to start: ${error.message}`);
		helper.fail(error.message);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
