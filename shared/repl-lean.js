// pi-repl's lean runtime: what its tools and commands do with the shared Lean session, through the
// session's helper (repl-lean-session.js, repl-lean-helper.js). Each function resolves with { text, details }
// for the host to bound and show; `tmux(args)` resolves with { code, stdout, stderr }. Every send and stop
// names the Lean project it comes from, and one from another project is refused before anything happens.

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { HelperClient } from "./repl-jupyter-helper.js";
import { defaultShell, readReadyMarker, runCommand } from "./repl-jupyter-session.js";
import { LEAN_HELPER_FILES, LEAN_HELPER_PROTOCOL_VERSION, RECORD_FILE, readLeanRecordFile } from "./repl-lean-helper.js";
import { LEAN_ATTACH, LEAN_SESSION_NAME, findLeanProject, preflightLean, readLeanSessionIdentity, startLeanSession, stopVerifiedLeanSession } from "./repl-lean-session.js";
import {
	REPL_SESSION_RECORD_ID_OPTION, classifyReplSessionRecordRoot, describeReplSessionRecordRoot, getReplSessionRecordPath, readReplSessionRecordStrict, recordEntryKey, renderReplSessionRecordMarkdown,
	replSessionRecordRootKeyTmux,
} from "./repl-session-record.js";

/** @typedef {(args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} Tmux */

const OWNER = /^[0-9a-f]{32}$/;
const STOP = "/repl stop lean (agent-repl stop lean outside Pi)";
const MAX_HELPER_WAIT_MS = 10 * 60 * 1000;
// How long a send waits, once its cell has settled, for the cell's record entry to be written.
const RECORD_WAIT_MS = 5000;

/** The lines the tools' guidance adds for Lean. */
export const LEAN_GUIDELINES = [
	"For Lean use target='lean': a shared Lean session in the project, for exploring beside its files (#check, #eval, #print, example … := by …, small lemmas), with its imports loaded once; proofs meant to last belong in the project's .lean files. Cells run one at a time, each from the last cell Lean reported no error for.",
	"In Lean, a cell with an error keeps nothing, so fix it and send it again under the same names; a name that was kept can't be redefined (use a new name). Imports are set when the session starts (PI_REPL_LEAN_IMPORTS), and nothing interrupts a cell.",
];

const lookup = (id) => `repl_status target='lean' execution='${id}'`;
const cancelled = (what) => new Error(`Cancelled before anything was sent: ${what}`);
const noSession = () => `No shared Lean session is running (${LEAN_SESSION_NAME}). Start one with repl_start runtime='lean', or /repl lean, from inside the Lean project.`;

/** The entry ID a send's request ID gives in the shared record. */
export const leanEntryId = (requestId) => `pi-repl:${recordEntryKey(requestId)}`;

function describeState(state, reason) {
	if (state === "ready") return "ready";
	if (state === "loading" || state === "starting") return "still loading its imports";
	return reason ?? state;
}

/**
 * Starts the session, or reuses the one running for the same project, and waits for its imports to load
 * and pass their check. Only a new session needs the project, Lean and the REPL found.
 * `root` is where session directories go (tests use their own).
 * @param {{ tmux: Tmux, cwd: string, timeoutMs?: number, signal?: AbortSignal, shell?: string, run?: typeof runCommand, root?: string }} options
 */
export async function startLeanRuntime({ tmux, cwd, timeoutMs = 120_000, signal, shell = defaultShell(), run = runCommand, root }) {
	const started = await startLeanSession({ tmux, cwd, preflight: () => preflightLean({ cwd, shell, run }), shell, timeoutMs, signal, ...(root ? { root } : {}) });
	const found = started.created ? started.preflight : null;
	const lines = [
		started.created ? `Started the shared Lean session: ${LEAN_SESSION_NAME}` : `The shared Lean session is already running; reused without restarting it (${LEAN_SESSION_NAME}).`,
		`Project: ${started.project}`,
		...(found ? [
			`Lean: ${found.toolchain}; the REPL: ${found.repl} (from ${found.replFrom}).`,
			`Imports: ${found.imports.length ? found.imports.join(", ") : "none"} (from ${found.importsFrom}).`,
			...(found.imports.includes("Mathlib") ? ["A session with Mathlib used 4–8 GB in testing, and grows as cells are kept."] : []),
		] : []),
		"Its one window is pi-repl's helper, which shows each cell and its result; cells go through the helper, so all are recorded.",
		started.ready
			? "Readiness: the imports loaded and Lean answers."
			: ["failed", "unusable", "repl-exited", "foreign"].includes(started.state)
				? `The session isn't usable: ${started.reason ?? started.state}. Stop it with ${STOP}.`
				: `Readiness: not confirmed within ${Math.round(timeoutMs / 1000)} s (${describeState(started.state, started.reason)}). It keeps loading, and takes no cells until it's ready; check repl_status target='lean'.`,
		...started.warnings.map((warning) => `Warning: ${warning}`),
		`Watch it (view only): ${LEAN_ATTACH}`,
	];
	return {
		text: lines.join("\n"),
		details: {
			runtime: "lean", sessionName: LEAN_SESSION_NAME, created: started.created, reused: started.reused, ready: started.ready, state: started.state,
			reason: started.reason ?? null, project: started.project, timeoutMs, attachCommand: LEAN_ATTACH, warnings: started.warnings,
			...(found ? { toolchain: found.toolchain, repl: found.repl, imports: found.imports } : {}),
		},
	};
}

/** Why the helper doesn't answer, as ready.json says if it can. */
function helperUnavailable(identity, error) {
	const marker = identity.dir ? readReadyMarker(identity.dir) : null;
	if (marker?.launchId === identity.owner && marker.state !== "ready" && marker.reason) return `The Lean session can't take cells: ${marker.reason} Stop it with ${STOP}.`;
	return `The Lean session's helper isn't answering (${error?.message ?? "no answer"}), so nothing was sent. It may still be starting, or it has ended: check repl_status target='lean', or stop it with ${STOP}.`;
}

/**
 * The session's helper, as this launch's: { identity, client, hello }. With `cwd`, the caller's Lean project
 * must be the session's. Given `identity`, the one the caller read, it's that launch's helper or none.
 * Throws a message for the agent if not.
 */
async function connectHelper(tmux, { signal, what = "nothing was sent.", cwd, identity: pinned } = {}) {
	if (signal?.aborted) throw cancelled(what);
	const identity = pinned ?? await readLeanSessionIdentity(tmux);
	if (!identity) throw new Error(noSession());
	if (identity.runtime !== "lean" || !OWNER.test(identity.owner) || !identity.dir || !identity.project) {
		throw new Error(`${LEAN_SESSION_NAME} isn't a complete pi-repl Lean session; it was left alone. Check it with repl_status target='lean'.`);
	}
	if (cwd !== undefined) {
		const project = findLeanProject(cwd);
		if (project !== identity.project) {
			throw new Error(`The Lean session belongs to the project ${identity.project}, ${project ? `not ${project}` : `and ${cwd} isn't in a Lean project`}; ${what.replace(/\.$/, "")}. Work from that project, or stop its session there to start one here.`);
		}
	}
	let client;
	try {
		client = await HelperClient.connect(join(identity.dir, LEAN_HELPER_FILES.socket), { timeoutMs: 3000 });
	} catch (error) {
		throw new Error(helperUnavailable(identity, error));
	}
	try {
		const hello = await client.request("hello", {}, { timeoutMs: 3000 });
		if (hello?.protocol !== LEAN_HELPER_PROTOCOL_VERSION) throw new Error(`The Lean session's helper speaks protocol ${hello?.protocol}, not ${LEAN_HELPER_PROTOCOL_VERSION} (pi-repl was upgraded while it ran); nothing was sent. Restart the session to use it.`);
		if (hello.launchId !== identity.owner) throw new Error("The helper on the Lean session's socket isn't this session's; nothing was sent.");
		return { identity, client, hello };
	} catch (error) {
		client.close();
		throw error;
	}
}

/**
 * Waits for the cell to settle, until `deadline` or `signal`; the cell goes on regardless. Once it has, its
 * record entry is waited for too, for up to RECORD_WAIT_MS.
 */
async function waitForSettled(client, snapshot, { deadline, signal }) {
	let recordDeadline = null;
	while (snapshot.state === "running" || snapshot.record === "pending") {
		if (snapshot.state !== "running") recordDeadline ??= Math.min(deadline, Date.now() + RECORD_WAIT_MS);
		const remaining = (recordDeadline ?? deadline) - Date.now();
		if (remaining <= 0 || signal?.aborted) return snapshot.state === "running" ? { ...snapshot, timedOut: true } : snapshot;
		let onAbort;
		const aborted = new Promise((resolve) => {
			onAbort = () => resolve(null);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		let next;
		try {
			next = await Promise.race([client.request("wait", { executionId: snapshot.executionId, since: snapshot.version, timeoutMs: Math.min(remaining, MAX_HELPER_WAIT_MS) }, { timeoutMs: remaining + 5000 }), aborted]);
		} catch (error) {
			return { ...snapshot, waitFailed: error.message };
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		if (!next) return snapshot.state === "running" ? { ...snapshot, timedOut: true } : snapshot;
		// The helper's own wait ran out: a settled cell is as it was.
		if (next.timedOut && next.state !== "running") return { ...next, timedOut: false };
		snapshot = next;
	}
	return snapshot;
}

/**
 * What the result says of the cell's record entry. Every line that names the entry has `entry <ID>`: it's
 * how the agent's own send is known when it's told of the record's new entries.
 */
function recordLine(snapshot, entryId) {
	switch (snapshot.record) {
		case "off": return `Not recorded: ${snapshot.recordError ?? "this session has no shared record"}.`;
		case "failed": return `Not recorded: entry ${entryId} couldn't be written (${snapshot.recordError ?? "unknown"}).`;
		case "pending": return snapshot.state === "running" ? `To be recorded as entry ${entryId} when it settles.` : `To be recorded as entry ${entryId}; the write isn't confirmed yet.`;
		default: return `Recorded as entry ${entryId}.`;
	}
}

/** A cell's outcome and output, for the agent: what happened, what to do next, then Lean's output. */
export function formatLeanExecution(snapshot, { code, timeoutMs, entryId } = {}) {
	const lines = [];
	if (snapshot.state === "completed") {
		lines.push(snapshot.kept ? "Lean kept the cell: later cells see what it declared." : "Lean reported an error, so nothing from the cell was kept; fix it and send it again.");
	} else if (snapshot.state === "unknown") {
		lines.push(`Outcome unknown: ${snapshot.reason ?? "the session can't tell what the cell did"}. It isn't resent; check repl_status target='lean'.`);
	} else if (snapshot.waitFailed) {
		lines.push(`The cell was taken, but waiting for it failed: ${snapshot.waitFailed}. It isn't resent; look it up with ${lookup(snapshot.executionId)}.`);
	} else if (timeoutMs === undefined) {
		lines.push(`Running; it goes on, and nothing interrupts a Lean cell. Look it up again with ${lookup(snapshot.executionId)}.`);
	} else {
		lines.push(`Still running after ${Math.round(timeoutMs / 1000)} s. It goes on: nothing interrupts a Lean cell, and it isn't resent. Look it up with ${lookup(snapshot.executionId)}.`);
	}
	if (entryId) lines.push(recordLine(snapshot, entryId));
	lines.push(`Execution: ${snapshot.executionId}`);
	if (code !== undefined) lines.push("", "Submitted code:", code.trimEnd());
	lines.push("", "Output:", snapshot.state === "running" && !snapshot.output ? "(not yet)" : snapshot.output || "(no output)");
	return lines.join("\n");
}

function executionDetails(snapshot, hello) {
	return {
		runtime: "lean", sessionName: LEAN_SESSION_NAME, lifetimeId: hello?.lifetimeId ?? null, executionId: snapshot.executionId, submissionId: snapshot.submissionId,
		state: snapshot.state, status: snapshot.status ?? null, kept: snapshot.kept ?? null, timedOut: Boolean(snapshot.timedOut), reason: snapshot.reason ?? null,
		record: snapshot.record ?? null,
	};
}

/**
 * Sends a cell from the Lean project `cwd` is in, and waits up to `timeoutMs` for it to settle. A wait that
 * runs out leaves the cell running; nothing is resent. The shared record's entry takes `label`, `mode` and
 * `requestId`, as the other runtimes' sends do.
 * @param {{ tmux: Tmux, cwd: string, code: string, timeoutMs?: number, signal?: AbortSignal, label?: string, ownerKey?: string, mode?: "agent" | "raw" | "literate", requestId?: string }} options
 */
export async function sendLeanCode({ tmux, cwd, code, timeoutMs = 20_000, signal, label = "", ownerKey = "", mode = "raw", requestId }) {
	if (typeof code !== "string" || !code.trim()) throw new Error("There's no Lean code to send.");
	const deadline = Date.now() + timeoutMs;
	const { identity, client, hello } = await connectHelper(tmux, { signal, what: "the cell wasn't sent.", cwd });
	try {
		const submissionId = `pi-${randomBytes(12).toString("hex")}`;
		if (signal?.aborted) throw cancelled("the cell wasn't sent.");
		let snapshot;
		try {
			snapshot = await client.request("execute", { lifetimeId: hello.lifetimeId, submissionId, code, label, ownerKey, mode, project: identity.project, ...(requestId ? { requestId } : {}) }, { timeoutMs: 10_000 });
		} catch (error) {
			if (error.code === "busy") throw new Error(`Another Lean cell is still running (execution ${error.details?.executionId}); nothing was sent. Wait for it: look it up with ${lookup(error.details?.executionId)}.`);
			if (error.code === "not-accepting") throw new Error(error.details?.state === "loading" || error.details?.state === "starting" ? `${error.message}` : `The Lean session isn't taking cells: ${error.message} Stop it with ${STOP}, and start a new one.`);
			if (error.code) throw new Error(`The Lean session refused the cell: ${error.message}`);
			throw new Error(`The connection to the Lean session's helper failed while sending (${error.message}). The cell may or may not have been taken; it won't be resent. Look it up with ${lookup(submissionId)}.`);
		}
		snapshot = await waitForSettled(client, snapshot, { deadline, signal });
		const entryId = leanEntryId(snapshot.recordRequestId);
		// Only a cell the session records has an entry to name.
		const recorded = snapshot.record !== "off";
		return {
			text: formatLeanExecution(snapshot, { code, timeoutMs, entryId }),
			details: { ...executionDetails(snapshot, hello), submittedCode: code, ...(recorded ? { recordEntryId: entryId } : {}), ...(snapshot.waitFailed ? { waitFailed: snapshot.waitFailed } : {}) },
			output: snapshot.output ?? "",
		};
	} finally {
		client.close();
	}
}

/** The REPL's resident memory, in MB, as ps reports it; null if it can't. */
async function residentMb(pid, run) {
	if (!Number.isSafeInteger(pid) || pid <= 1) return null;
	const result = await run("ps", ["-o", "rss=", "-p", String(pid)], { timeoutMs: 3000 });
	const kb = Number(result.stdout.trim());
	return result.code === 0 && Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
}

/**
 * The session's state: its project, imports, helper and REPL, and the latest cell; or, given `execution`
 * (an execution or submission ID), that cell exactly.
 * @param {{ tmux: Tmux, execution?: string, run?: typeof runCommand }} options
 */
export async function leanStatus({ tmux, execution, run = runCommand }) {
	const identity = await readLeanSessionIdentity(tmux);
	if (!identity) return { text: noSession(), details: { runtime: "lean", sessionName: LEAN_SESSION_NAME, running: false } };
	if (execution) {
		const { client, hello } = await connectHelper(tmux, { identity });
		try {
			const found = await client.request("lookup", /^[0-9a-f]{32}$/.test(execution) ? { executionId: execution } : { submissionId: execution }, { timeoutMs: 3000 });
			return { text: formatLeanExecution(found, { entryId: leanEntryId(found.recordRequestId) }), details: { runtime: "lean", sessionName: LEAN_SESSION_NAME, running: true, execution: executionDetails(found, hello) } };
		} catch (error) {
			if (error.code === "unknown-execution") throw new Error(`No cell with that ID reached this Lean session (${execution}); if a send failed before the helper took it, it didn't run here.`);
			if (error.code === "expired") throw new Error("This Lean session no longer keeps that cell; it won't be run again.");
			throw error;
		} finally {
			client.close();
		}
	}
	const lines = [`Shared Lean session: ${LEAN_SESSION_NAME}.`, `- Project: ${identity.project}`];
	let status = null;
	try {
		const { client } = await connectHelper(tmux, { identity });
		try { status = await client.request("status", {}, { timeoutMs: 3000 }); } finally { client.close(); }
	} catch (error) {
		lines.push(`- The helper: ${error.message}`);
	}
	let memory = null;
	if (status) {
		memory = await residentMb(status.replPid, run).catch(() => null);
		lines.push(`- Imports: ${status.imports?.length ? status.imports.join(", ") : "none"}.`);
		if (status.state === "ready") lines.push(`- Ready: the imports loaded, and cells run from the last one Lean kept. ${status.cells} cell${status.cells === 1 ? "" : "s"} so far.`);
		else if (status.state === "loading" || status.state === "starting") lines.push("- Loading its imports: it takes no cells until they've loaded and passed their check.");
		else lines.push(`- Not usable (${status.state}): ${status.reason ?? "see the helper's window"} Stop it with ${STOP}.`);
		if (memory !== null) lines.push(`- The REPL's memory: ${memory} MB (PID ${status.replPid}).`);
		for (const warning of status.warnings ?? []) lines.push(`- Warning: ${warning.message}`);
		const shown = status.current ?? status.latest;
		if (shown) lines.push("", status.current ? "The cell running now:" : "The latest cell:", formatLeanExecution(shown, { entryId: leanEntryId(shown.recordRequestId) }));
	}
	const record = await sessionRecord(tmux, identity);
	lines.push(record?.record ? `- Clean shared record: ${record.path} (${record.record.entries.length} entries).`
		: record?.problem ? `- Clean shared record: not read: ${record.problem}`
		: "- Clean shared record: none; this session's cells aren't recorded.");
	lines.push("", `Watch it (view only): ${LEAN_ATTACH}`);
	return {
		text: lines.join("\n"),
		details: {
			runtime: "lean", sessionName: LEAN_SESSION_NAME, running: true, project: identity.project, recordId: record?.recordId ?? null, recordPath: record?.path ?? null,
			helper: status ? status.state : "unavailable", imports: status?.imports ?? null, memoryMb: memory, current: status?.current ? executionDetails(status.current, status) : null, attachCommand: LEAN_ATTACH,
		},
	};
}

/**
 * The session's shared record, as DIR/record.json names it, but only if it is this session's, and only when
 * the record directory the session bound is this client's own: read as repl_history reads, creating and
 * changing nothing.
 * { recordId, path, record } or, when it isn't read, { recordId, path, record: null, problem }; null with none.
 */
async function sessionRecord(tmux, identity) {
	if (!identity?.dir) return null;
	let named;
	try {
		named = readLeanRecordFile(join(identity.dir, RECORD_FILE), identity.owner);
	} catch {
		return null;
	}
	// Started without a record.
	if (named.off) return null;
	const option = await tmux(["show-options", "-qv", "-t", identity.sessionId, REPL_SESSION_RECORD_ID_OPTION]);
	if (option.code !== 0 || option.stdout.trim() !== named.recordId) return null;
	const expected = { sessionName: LEAN_SESSION_NAME, tmuxSessionId: identity.sessionId, tmuxSessionCreatedAt: Number(identity.createdAt), runtime: "lean" };
	if (named.identity.sessionName !== expected.sessionName || named.identity.tmuxSessionId !== expected.tmuxSessionId || named.identity.tmuxSessionCreatedAt !== expected.tmuxSessionCreatedAt) return null;
	const options = { root: named.root };
	const found = { recordId: named.recordId, path: getReplSessionRecordPath(named.recordId, options) };
	try {
		const stored = await replSessionRecordRootKeyTmux(tmux, expected).readKey();
		if (stored !== named.rootKey || classifyReplSessionRecordRoot(stored, options) !== "verified") {
			return { ...found, record: null, problem: `its record directory, ${named.root}, has gone or been replaced since the session started.` };
		}
		// This client's own record directory, from its temporary directory, as repl_history would use.
		if (classifyReplSessionRecordRoot(stored) !== "verified") {
			return { ...found, record: null, problem: describeReplSessionRecordRoot("different", LEAN_SESSION_NAME) };
		}
		return { ...found, record: readReplSessionRecordStrict(named.recordId, expected, options) };
	} catch (error) {
		return { ...found, record: null, problem: `${error.message.replace(/\.$/, "")}.` };
	}
}

/**
 * /repl export lean: the session's clean record as canonical Markdown, in a new file in `cwd` that never
 * replaces another.
 * @param {{ tmux: Tmux, cwd: string }} options
 */
export async function exportLeanRecord({ tmux, cwd }) {
	const identity = await readLeanSessionIdentity(tmux);
	if (!identity) return { text: noSession(), details: { exported: false } };
	const found = await sessionRecord(tmux, identity);
	if (!found?.record) return { text: `${LEAN_SESSION_NAME} has no clean record to export: ${found?.problem ? `it wasn't read: ${found.problem}` : "it was started without one, or its record can't be read."}`, details: { exported: false } };
	const markdown = renderReplSessionRecordMarkdown(found.record);
	const base = `${LEAN_SESSION_NAME}.record.${new Date().toISOString().replace(/[:.]/g, "-")}`;
	for (let suffix = 0; suffix < 100; suffix++) {
		const path = join(cwd, `${base}${suffix ? `-${suffix}` : ""}.md`);
		try {
			writeFileSync(path, markdown, { encoding: "utf8", flag: "wx", mode: 0o600 });
			return { text: `Exported ${found.record.entries.length} clean record entries to ${path}`, details: { exported: true, path, entries: found.record.entries.length } };
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
		}
	}
	throw new Error("Could not choose an unused export filename.");
}

/**
 * The verified stop, as the person asked for it, from the session's project: from another, nothing is
 * stopped, since it would end someone else's definitions.
 * @param {{ tmux: Tmux, cwd: string, stop?: typeof stopVerifiedLeanSession, root?: string }} options
 */
export async function stopLeanSession({ tmux, cwd, stop = stopVerifiedLeanSession, root }) {
	const identity = await readLeanSessionIdentity(tmux);
	if (!identity) return { text: noSession(), details: { stopped: false, warnings: [] } };
	if (!identity.project) {
		return { text: `${LEAN_SESSION_NAME} doesn't name its project yet (it may still be starting), so it wasn't stopped. Check it with repl_status target='lean'.`, details: { stopped: false, warnings: [] } };
	}
	const project = findLeanProject(cwd);
	if (project !== identity.project) {
		return { text: `The Lean session belongs to the project ${identity.project}, ${project ? `not ${project}` : `and ${cwd} isn't in a Lean project`}; it wasn't stopped. Stop it from that project.`, details: { stopped: false, warnings: [], project: identity.project } };
	}
	// Only the session checked here: one that replaced it meanwhile is left alone.
	const result = await stop({ tmux, expected: identity, ...(root ? { root } : {}) });
	const cleaned = result.signals.length ? ` Cleaned up ${new Set(result.signals.map((entry) => entry.pid)).size} surviving process(es).` : "";
	const said = result.verified
		? `Stopped the shared Lean session: ${LEAN_SESSION_NAME}. Its helper and REPL exited, and every definition made in it is gone; the record keeps the cells.${cleaned}`
		: `Partly stopped the shared Lean session: the tmux session ${LEAN_SESSION_NAME} was removed, and the processes pi-repl found have ended${result.signals.length ? ` (${new Set(result.signals.map((entry) => entry.pid)).size} after a signal)` : ""}. It couldn't confirm that the helper and REPL ended too: check for them before starting a new one.`;
	return { text: `${said}${result.warnings.length ? `\n${result.warnings.join("\n")}` : ""}`, details: { stopped: true, ...result } };
}
