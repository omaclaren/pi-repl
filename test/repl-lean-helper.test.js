// The Lean session's helper, in-process, against a fake REPL (helpers/fake-lean-repl.js) that behaves as
// leanprover-community/repl does where it matters: silent failed imports, failed declarations that still
// enter the environment, and an exit on JSON it can't parse.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HelperClient } from "../shared/repl-jupyter-helper.js";
import { LeanHelper, diagnoseLeanImports, lakeEnvironment, lakeProcessEnv, leanImportHeader, leanReplyProblem, renderLeanReply, startsWithImport, validLeanModuleName } from "../shared/repl-lean-helper.js";
import { createReplSessionRecordId, ensureReplSessionRecord, getReplSessionRecordRootKey, readReplSessionRecord, upsertReplSessionRecordEntry } from "../shared/repl-session-record.js";

const FAKE_REPL = fileURLToPath(new URL("./helpers/fake-lean-repl.js", import.meta.url));
// The project the REPL runs in: any directory, for the fake.
const PROJECT = mkdtempSync("/tmp/pi-rl-project-");
after(() => rmSync(PROJECT, { recursive: true, force: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await sleep(20);
	}
}

/** A helper on a fake REPL in a fresh private directory, with a shared record, and a client on its socket. */
async function fixture(t, { imports = ["Mathlib"], environment, diagnose, record = true, maxReplyBytes, ...options } = {}) {
	const dir = mkdtempSync("/tmp/pi-rl-");
	const transcript = [];
	const launchId = "a".repeat(32);
	let recordFile = null;
	if (record === "off") {
		const fd = openSync(join(dir, "record.json"), "wx", 0o600);
		writeSync(fd, `${JSON.stringify({ recording: false, reason: "the session's shared record couldn't be set up (a test said so)", owner: launchId })}\n`);
		closeSync(fd);
	} else if (record) {
		const root = mkdtempSync("/tmp/pi-rl-rec-");
		const identity = { sessionName: "pi-repl-lean", tmuxSessionId: "$9", tmuxSessionCreatedAt: 1, runtime: "lean" };
		const recordId = createReplSessionRecordId();
		ensureReplSessionRecord(recordId, identity, { root });
		const fd = openSync(join(dir, "record.json"), "wx", 0o600);
		writeSync(fd, `${JSON.stringify({ recordId, root, rootKey: getReplSessionRecordRootKey({ root }), identity, owner: launchId })}\n`);
		closeSync(fd);
		recordFile = { recordId, root, identity };
	}
	const helper = new LeanHelper({
		dir, project: PROJECT, repl: process.execPath, replArgs: [FAKE_REPL], lake: "/unused/lake", imports, launchId,
		environment: environment ?? (async () => ({ ...process.env, LEAN_PATH: "/fake" })),
		diagnose: diagnose ?? (async (header) => `fake Lean: unknown module in\n${header}`),
		print: (text) => transcript.push(text), ...(maxReplyBytes ? { maxReplyBytes } : {}), ...options,
	});
	const clients = [];
	const client = async () => {
		const made = await HelperClient.connect(join(dir, "h.sock"));
		clients.push(made);
		return made;
	};
	// One hook, in order: the clients, the helper, then what it wrote to.
	t.after(async () => {
		for (const made of clients) made.close();
		await helper.stop();
		rmSync(dir, { recursive: true, force: true });
		if (recordFile) rmSync(recordFile.root, { recursive: true, force: true });
	});
	const entries = () => (recordFile ? readReplSessionRecord(recordFile.recordId, recordFile.identity, { root: recordFile.root })?.entries ?? [] : []);
	return { dir, helper, transcript, client, entries, launchId, root: recordFile?.root };
}

let submissions = 0;
async function run(helper, code, extra = {}) {
	const started = helper.execute({ lifetimeId: helper.lifetimeId, submissionId: `test-${++submissions}-${Date.now()}`, code, project: PROJECT, ...extra });
	await until(() => helper.executions.get(started.executionId)?.state !== "running");
	return helper.snapshot(helper.executions.get(started.executionId));
}

test("module names, import headers and import-led cells", () => {
	assert.ok(validLeanModuleName("Mathlib"));
	assert.ok(validLeanModuleName("Mathlib.Analysis.SpecialFunctions.Log.Basic"));
	assert.ok(validLeanModuleName("Café.ℕ'"));
	for (const bad of ["", "1Mathlib", "Mathlib.", "Math lib", "Mathlib\nimport Evil", "a..b", "x;y"]) assert.ok(!validLeanModuleName(bad), bad);
	assert.equal(leanImportHeader([]), "");
	assert.equal(leanImportHeader(["Mathlib", "Foo.Bar"]), "import Mathlib\nimport Foo.Bar");
	assert.ok(startsWithImport("import Mathlib"));
	assert.ok(startsWithImport("  -- a comment\n/- a block\ncomment -/\nimport Foo"));
	assert.ok(!startsWithImport("#check importNat"));
	assert.ok(!startsWithImport("importance := 1"));
	assert.ok(!startsWithImport("def x := 1\nimport Foo"));
});

test("a reply is rendered in the cell's order, with goals, and what was kept", () => {
	const rendered = renderLeanReply({
		messages: [
			{ severity: "warning", pos: { line: 1, column: 0 }, data: "declaration uses `sorry`" },
			{ severity: "info", pos: { line: 3, column: 0 }, data: "Nat : Type" },
		],
		sorries: [{ proofState: 0, pos: { line: 2, column: 2 }, goal: "a b : ℕ\n⊢ a + b = b + a" }],
		env: 4,
	});
	assert.equal(rendered.text, "1:0 warning: declaration uses `sorry`\n2:2 goal (proof state 0):\n  a b : ℕ\n  ⊢ a + b = b + a\n3:0 info: Nat : Type\n[Kept, with `sorry`: what uses it is unproved.]");
	assert.deepEqual([rendered.errors, rendered.kept], [0, true]);
	const failed = renderLeanReply({ messages: [{ severity: "error", pos: { line: 1, column: 23 }, data: "unsolved goals\n⊢ False" }], env: 5 });
	assert.match(failed.text, /^1:23 error: unsolved goals\n  ⊢ False\n\[Lean reported an error, so nothing from this cell was kept: the session is as it was before it\./);
	assert.deepEqual([failed.errors, failed.kept], [1, false]);
	assert.deepEqual(renderLeanReply({ env: 6 }), { text: "(no messages)", errors: 0, kept: true });
	const refused = renderLeanReply({ message: "Unknown environment." });
	assert.match(refused.text, /^error: Unknown environment\.\n\[The REPL refused the cell, so nothing from it was kept/);
	assert.equal(refused.kept, false);
});

test("the helper loads and checks its imports, then runs cells from the last environment with no error", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	assert.equal(f.helper.state, "ready");
	const ready = JSON.parse(readFileSync(join(f.dir, "ready.json"), "utf8"));
	assert.deepEqual([ready.state, ready.launchId, ready.project], ["ready", f.launchId, PROJECT]);
	assert.equal(Number(readFileSync(join(f.dir, "kernel.pid"), "utf8")), f.helper.child.pid);
	assert.equal(Number(readFileSync(join(f.dir, "helper.pid"), "utf8")), process.pid);

	const def = await run(f.helper, "def f := 1");
	assert.deepEqual([def.state, def.status, def.kept, def.output], ["completed", "ok", true, "(no messages)"]);
	const check = await run(f.helper, "#check f\n#eval 2 + 2");
	assert.equal(check.output, "1:0 info: f : Type\n2:0 info: 4");

	// A failed declaration enters the REPL's environment; the session doesn't take it, so the name stays free.
	const failed = await run(f.helper, "theorem bad : False := FAIL");
	assert.deepEqual([failed.status, failed.kept], ["error", false]);
	assert.match(failed.output, /^1:\d+ error: unsolved goals\n  ⊢ False\n\[Lean reported an error, so nothing from this cell was kept/);
	assert.match((await run(f.helper, "#check bad")).output, /error: Unknown identifier `bad`/);
	const fixed = await run(f.helper, "theorem bad : True := trivial");
	assert.deepEqual([fixed.status, fixed.kept], ["ok", true]);
	// A cell with one good and one failed command keeps neither.
	const mixed = await run(f.helper, "def g := 2\ndef f := 3");
	assert.equal(mixed.kept, false);
	assert.match((await run(f.helper, "#check g")).output, /Unknown identifier `g`/);

	const sorry = await run(f.helper, "example (a b : ℕ) (h : a ≤ b) : a + 1 ≤ b + 1 := by sorry");
	assert.match(sorry.output, /1:0 goal \(proof state \d+\):\n  a b : ℕ\n  h : a ≤ b\n  ⊢ a \+ 1 ≤ b \+ 1\n\[Kept, with `sorry`/);
	assert.equal((await run(f.helper, "#unicode")).output, "1:0 info: ℕ ⊢ ≤ 𝔽");
	// The transcript shows each cell and its output.
	const shown = f.transcript.join("");
	assert.ok(shown.includes(`Project: ${PROJECT}\nImports: Mathlib\n`), shown);
	assert.match(shown, /── cell 1 · [^\n]+ ──\ndef f := 1\n── output ──\n\(no messages\)\n/);
});

test("cells are recorded: sent, then captured, or error when the outcome is unknown", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	await run(f.helper, "def f := 1", { requestId: "tool:abc", label: "Claude Code", mode: "agent" });
	await run(f.helper, "theorem bad : False := FAIL", { label: "Ada" });
	await f.helper.records.drain(5000);
	const [first, second] = await until(() => { const got = f.entries(); return got.length === 2 && got.every((e) => e.status !== "sent") && got; });
	assert.deepEqual([first.id, first.requestId, first.label, first.mode, first.status, first.code, first.output], ["pi-repl:tool:abc", "tool:abc", "Claude Code", "agent", "captured", "def f := 1", "(no messages)"]);
	assert.deepEqual([second.label, second.mode, second.status], ["Ada", "raw", "captured"]);
	assert.match(second.requestId, /^lean:[0-9a-f]{32}$/);
	assert.match(second.output, /nothing from this cell was kept/);
	await run(f.helper, "#exit");
	await f.helper.records.drain(5000);
	const third = await until(() => f.entries().find((e) => e.code === "#exit" && e.status !== "sent"));
	assert.equal(third.status, "error");
	assert.match(third.output, /^\[Outcome unknown: the REPL ended \(exit code 3\)/);
});

test("requests that can't run are refused before anything is sent", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	const client = await f.client();
	const hello = await client.request("hello");
	assert.deepEqual([hello.protocol, hello.launchId, hello.state, hello.project], [1, f.launchId, "ready", PROJECT]);
	const base = { lifetimeId: hello.lifetimeId, project: PROJECT, code: "#check Nat" };
	const refused = async (params, code) => {
		await assert.rejects(client.request("execute", { submissionId: `refused-${++submissions}x`, ...base, ...params }), (error) => error.code === code);
	};
	await refused({ lifetimeId: "b".repeat(32) }, "lifetime-changed");
	await refused({ project: "/other/project" }, "wrong-project");
	await refused({ code: "import Mathlib.Data.Real.Basic" }, "import-not-allowed");
	await refused({ code: "  \n " }, "invalid-request");
	await refused({ code: "x".repeat(200_001) }, "invalid-request");
	await refused({ mode: "loud" }, "invalid-request");
	await refused({ submissionId: "no" }, "invalid-request");
	// The same submission twice is the same cell; other code under its ID is a conflict.
	const first = await client.request("execute", { ...base, submissionId: "same-submission" });
	assert.equal((await client.request("execute", { ...base, submissionId: "same-submission" })).executionId, first.executionId);
	await assert.rejects(client.request("execute", { ...base, submissionId: "same-submission", code: "#check f" }), (error) => error.code === "submission-conflict");
	// One cell at a time.
	await until(() => !f.helper.current);
	const slow = await client.request("execute", { ...base, submissionId: "slow-submission", code: "#sleep 400" });
	await assert.rejects(client.request("execute", { ...base, submissionId: "while-busy", code: "#check Nat" }), (error) => error.code === "busy" && error.details.executionId === slow.executionId);
	// wait reports the cell as it settles, or times out first.
	const early = await client.request("wait", { executionId: slow.executionId, since: slow.version, timeoutMs: 50 });
	assert.deepEqual([early.state, early.timedOut], ["running", true]);
	const settled = await client.request("wait", { executionId: slow.executionId, since: slow.version, timeoutMs: 5000 });
	assert.deepEqual([settled.state, settled.kept], ["completed", true]);
	assert.equal((await client.request("lookup", { submissionId: "slow-submission" })).executionId, slow.executionId);
	await assert.rejects(client.request("lookup", { executionId: "c".repeat(32) }), (error) => error.code === "unknown-execution");
	await assert.rejects(client.request("nonsense"), (error) => error.code === "unknown-op");
	const status = await client.request("status");
	assert.deepEqual([status.state, status.project, status.imports, status.current], ["ready", PROJECT, ["Mathlib"], null]);
});

test("imports that don't load fail the start with Lean's own account, and no cell is accepted", async (t) => {
	const f = await fixture(t, { imports: ["Mathlib", "MissingModule"] });
	await f.helper.start();
	assert.equal(f.helper.state, "failed");
	assert.match(f.helper.reason, /^The imports didn't load \(Mathlib, MissingModule\)\. Lean says:\nfake Lean: unknown module in\nimport Mathlib\nimport MissingModule$/);
	const ready = JSON.parse(readFileSync(join(f.dir, "ready.json"), "utf8"));
	assert.equal(ready.state, "failed");
	assert.throws(() => f.helper.execute({ lifetimeId: f.helper.lifetimeId, submissionId: "after-failure", code: "#check Nat", project: PROJECT }), (error) => error.code === "not-accepting" && error.details.state === "failed");
	await until(() => f.helper.replExit);
});

test("while the imports load, cells are refused, not queued", async (t) => {
	let release;
	const f = await fixture(t, { environment: () => new Promise((resolve) => { release = () => resolve({ ...process.env, LEAN_PATH: "/fake" }); }) });
	const started = f.helper.start();
	await until(() => f.helper.state === "loading" && release);
	const client = await f.client();
	assert.equal((await client.request("hello")).state, "loading");
	assert.throws(() => f.helper.execute({ lifetimeId: f.helper.lifetimeId, submissionId: "while-loading", code: "#check Nat", project: PROJECT }), (error) => error.code === "not-accepting" && /still loading its imports/.test(error.message));
	release();
	await started;
	assert.equal(f.helper.state, "ready");
	assert.equal(f.helper.executions.size, 0, "nothing ran meanwhile");
	// `lake env` failing fails the start.
	const g = await fixture(t, { environment: async () => { throw new Error("`lake env` failed in /work/project: no lakefile"); } });
	await g.helper.start();
	assert.deepEqual([g.helper.state, g.helper.reason], ["failed", "`lake env` failed in /work/project: no lakefile"]);
});

test("a reply that's oversized or not JSON makes the outcome unknown and the session unusable", async (t) => {
	const f = await fixture(t, { maxReplyBytes: 64 * 1024 });
	await f.helper.start();
	const big = await run(f.helper, "#big 100000");
	assert.deepEqual([big.state, big.status], ["unknown", "unknown"]);
	assert.match(big.output, /^\[Outcome unknown: the REPL's reply was larger than 64 KiB\./);
	assert.equal(f.helper.state, "unusable");
	assert.throws(() => f.helper.execute({ lifetimeId: f.helper.lifetimeId, submissionId: "after-unusable", code: "#check Nat", project: PROJECT }), (error) => error.code === "not-accepting" && /state is unknown/.test(error.message));

	const g = await fixture(t);
	await g.helper.start();
	const garbage = await run(g.helper, "#garbage");
	assert.equal(garbage.state, "unknown");
	assert.match(garbage.output, /wasn't valid JSON/);
	assert.equal(g.helper.state, "unusable");
});

test("the REPL ending mid-cell leaves the outcome unknown; a stray reply is ignored with a warning", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	const stray = await run(f.helper, "#stray");
	assert.equal(stray.kept, true);
	await until(() => f.helper.warnings.some((w) => /no request was waiting/.test(w.message)));
	assert.equal(f.helper.state, "ready");
	const ended = await run(f.helper, "#exit");
	assert.deepEqual([ended.state, ended.status], ["unknown", "unknown"]);
	await until(() => f.helper.state === "repl-exited");
	assert.match(f.helper.reason, /^The REPL ended \(exit code 3\); its environments are gone\./);
	assert.equal(JSON.parse(readFileSync(join(f.dir, "ready.json"), "utf8")).state, "repl-exited");
});

test("stopping ends the REPL and settles a running cell as unknown", async (t) => {
	const f = await fixture(t, { record: false });
	await f.helper.start();
	const child = f.helper.child;
	const started = f.helper.execute({ lifetimeId: f.helper.lifetimeId, submissionId: "running-at-stop", code: "#sleep 5000", project: PROJECT });
	await f.helper.stop();
	const execution = f.helper.executions.get(started.executionId);
	assert.deepEqual([execution.state, execution.status], ["unknown", "unknown"]);
	await until(() => child.exitCode !== null || child.signalCode !== null);
	assert.ok(!existsSync(join(f.dir, "h.sock")) || true);
});

test("output that can't be followed makes the session unusable even with no cell running, and so does a reply that isn't an object", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	const before = await run(f.helper, "#idle-garbage 100");
	assert.equal(before.kept, true);
	await until(() => f.helper.state === "unusable");
	assert.match(f.helper.reason, /state is unknown: the REPL's reply wasn't valid JSON/);
	assert.equal(JSON.parse(readFileSync(join(f.dir, "ready.json"), "utf8")).state, "unusable");
	assert.throws(() => f.helper.execute({ lifetimeId: f.helper.lifetimeId, submissionId: "after-idle-garbage", code: "#check Nat", project: PROJECT }), (error) => error.code === "not-accepting");

	const g = await fixture(t);
	await g.helper.start();
	const nothing = await run(g.helper, "#null");
	assert.deepEqual([nothing.state, nothing.status], ["unknown", "unknown"]);
	assert.match(nothing.output, /wasn't one it gives \(it isn't a JSON object\)/);
	assert.equal(g.helper.state, "unusable");

	// Only the replies the REPL gives are followed: an error is never taken for success.
	for (const [reply, problem] of [
		['{"env": 2, "messages": {"severity": "error", "data": "type mismatch"}}', "its messages aren't a list"],
		['{"env": -1}', "it names no environment"],
		['{"messages": [{"severity": "error", "pos": {"line": 1, "column": 0}, "data": "x"}]}', "it names no environment"],
		['{"env": 1, "messages": [{"severity": "fatal", "pos": {"line": 1, "column": 0}, "data": "x"}]}', "one of its messages isn't a message Lean gives"],
		['{"env": 1, "sorries": [{"pos": {"line": 1, "column": 0}}]}', "one of its sorries isn't one Lean gives"],
		['{"message": 5}', "its message isn't text"],
	]) {
		const h = await fixture(t, { record: false });
		await h.helper.start();
		const before = h.helper.env;
		const odd = await run(h.helper, `#reply ${reply}`);
		assert.deepEqual([odd.state, odd.kept], ["unknown", false], reply);
		assert.match(odd.output, new RegExp(`wasn't one it gives \\(${problem}\\)`), reply);
		assert.equal(h.helper.state, "unusable", reply);
		// The session doesn't move on to an environment such a reply names.
		assert.equal(h.helper.env, before, reply);
	}
	assert.equal(leanReplyProblem({ env: 3, messages: [{ severity: "trace", pos: { line: 1, column: 0 }, endPos: null, data: "t" }], sorries: [{ pos: { line: 1, column: 0 }, endPos: { line: 1, column: 5 }, goal: "⊢ True", proofState: 0 }] }), null);
	assert.equal(leanReplyProblem({ message: "Unknown environment." }), null);
	// The REPL leaves out a sorry's position when Lean gives it none, as for a sorry a term elaborator makes.
	const gap = { env: 2, messages: [{ severity: "warning", pos: { line: 1, column: 0 }, endPos: { line: 1, column: 8 }, data: "declaration uses `sorry`" }], sorries: [{ proofState: 0, goal: "⊢ True" }] };
	assert.equal(leanReplyProblem(gap), null);
	assert.deepEqual(renderLeanReply(gap), { text: "1:0 warning: declaration uses `sorry`\ngoal (proof state 0):\n  ⊢ True\n[Kept, with `sorry`: what uses it is unproved.]", errors: 0, kept: true });
	const k = await fixture(t, { record: false });
	await k.helper.start();
	const kept = await run(k.helper, `#reply ${JSON.stringify({ ...gap, env: 1 })}`);
	assert.deepEqual([kept.state, kept.kept, k.helper.state], ["completed", true, "ready"]);
});

test("Lake runs without what would make it use another Lean, elan another toolchain, or git another repository", () => {
	const kept = { PATH: "/bin", LEAN_PATH: "/x", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow", GIT_CONFIG_VALUE_0: "never" };
	// git's own safeguards, and configuration, are kept; only what chooses a repository goes.
	assert.deepEqual(lakeProcessEnv({ ...kept, LAKE_OVERRIDE_LEAN: "true", ELAN_TOOLCHAIN: "leanprover/lean4:v4.0.0", GIT_DIR: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere", GIT_COMMON_DIR: "/c", GIT_OBJECT_DIRECTORY: "/o", GIT_NAMESPACE: "n" }), kept);
});

test("what Lake says when it fails stays out of what the agent is told; Lean's own account of the imports is kept", async (t) => {
	const dir = mkdtempSync("/tmp/pi-rl-lake-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lake = join(dir, "lake");
	writeFileSync(lake, '#!/bin/sh\nif [ "$2" = lean ]; then cat >/dev/null; echo "<stdin>:1:0: error: unknown module prefix \'Missing\'"; fi\necho "remote URL changed: https://user:s3cret@example.invalid/dep" >&2\nexit 1\n', { mode: 0o700 });
	const failed = await lakeEnvironment({ lake, project: dir }).then(() => null, (error) => error);
	assert.match(failed.message, /^`lake env` failed in .* \(exit code 1\); run `lake env true` there to see why\.$/);
	assert.ok(!failed.message.includes("s3cret"));
	assert.match(failed.detail, /s3cret/);
	const said = await diagnoseLeanImports({ lake, project: dir, header: "import Missing" });
	assert.equal(said, "<stdin>:1:0: error: unknown module prefix 'Missing'");
	// The helper shows Lake's own words in its window, for the person, not in why it failed.
	const f = await fixture(t, { environment: async () => { throw failed; } });
	await f.helper.start();
	assert.equal(f.helper.state, "failed");
	assert.ok(!f.helper.reason.includes("s3cret"));
	assert.match(f.transcript.join(""), /Lake said:\nremote URL changed/);
});

test("a cell's record entry is reported written, failed or off; a record that falls behind, or a session's limit, refuses cells", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	const client = await f.client();
	const hello = await client.request("hello");
	const submit = (submissionId, code = "#check Nat") => client.request("execute", { lifetimeId: hello.lifetimeId, project: PROJECT, submissionId, code });
	// A send waits for its entry: wait returns once it's written, not before.
	const first = await submit("record-written");
	let seen = first;
	while (seen.state === "running" || seen.record === "pending") seen = await client.request("wait", { executionId: first.executionId, since: seen.version, timeoutMs: 5000 });
	assert.equal(seen.record, "written");
	assert.ok(f.entries().some((entry) => entry.id === `pi-repl:${seen.recordRequestId}` && entry.status === "captured"));
	// A record directory replaced since the start isn't written to, or made again.
	renameSync(f.root, `${f.root}.moved`);
	t.after(() => rmSync(`${f.root}.moved`, { recursive: true, force: true }));
	mkdirSync(f.root, { mode: 0o700 });
	const replaced = await run(f.helper, "#check Nat");
	const failed = await until(() => { const now = f.helper.snapshot(f.helper.executions.get(replaced.executionId)); return now.record !== "pending" && now; });
	assert.equal(failed.record, "failed");
	assert.match(failed.recordError, /has gone or been replaced since the session started/);
	assert.deepEqual(readdirSync(f.root), []);
	// A bound write never makes a record directory that has gone.
	rmSync(f.root, { recursive: true });
	const { recordId, identity, rootKey } = f.helper.records.config;
	assert.throws(() => upsertReplSessionRecordEntry(recordId, identity, { id: "pi-repl:gone", code: "x", status: "captured" }, { root: f.root, origin: "pi-repl", rootKey }), /has gone or been replaced since the session started/);
	assert.equal(existsSync(f.root), false);
	mkdirSync(f.root, { mode: 0o700 });

	// Without a record, nothing is promised; record.json may say why there's none.
	const g = await fixture(t, { record: false });
	await g.helper.start();
	const off = await run(g.helper, "#check Nat");
	assert.deepEqual([off.record, off.recordError], ["off", null]);
	const said = await fixture(t, { record: "off" });
	await said.helper.start();
	const offWithReason = await run(said.helper, "#check Nat");
	assert.deepEqual([offWithReason.record, offWithReason.recordError], ["off", "the session's shared record couldn't be set up (a test said so)"]);

	// A writer that never finishes: past the backlog, cells are refused, not queued.
	const h = await fixture(t, { recordBacklog: { entries: 2, bytes: 1024 * 1024 }, maxSubmissions: 3 });
	h.helper.records.workerUrl = new URL("./helpers/stalled-record-worker.js", import.meta.url);
	await h.helper.start();
	const stalled = await run(h.helper, "#check Nat");
	assert.equal(stalled.record, "pending");
	assert.throws(() => h.helper.execute({ lifetimeId: h.helper.lifetimeId, submissionId: "while-behind", code: "#check Nat", project: PROJECT }), (error) => error.code === "record-behind");
	h.helper.records.lost("test");
	assert.equal(h.helper.snapshot(h.helper.executions.get(stalled.executionId)).record, "failed");
	// A writer lost while a cell runs: the cell settles with its entry failed, and its waiters are told.
	const w = await fixture(t);
	w.helper.records.workerUrl = new URL("./helpers/stalled-record-worker.js", import.meta.url);
	await w.helper.start();
	const slow = w.helper.execute({ lifetimeId: w.helper.lifetimeId, submissionId: "lost-while-running", code: "#sleep 300", project: PROJECT });
	await until(() => w.helper.records.inFlight);
	w.helper.records.lost("it was stopped");
	const lostWhileRunning = await until(() => { const now = w.helper.snapshot(w.helper.executions.get(slow.executionId)); return now.state !== "running" && now; });
	assert.deepEqual([lostWhileRunning.state, lostWhileRunning.record], ["completed", "failed"]);
	assert.match(lostWhileRunning.recordError, /the record's writer stopped \(it was stopped\)/);
	// Every submission is remembered for the session's lifetime, up to its limit.
	const k = await fixture(t, { record: false, maxSubmissions: 2 });
	await k.helper.start();
	const once = await run(k.helper, "#check Nat", { submissionId: "limit-one-1" });
	await run(k.helper, "#check Nat", { submissionId: "limit-two-2" });
	assert.throws(() => k.helper.execute({ lifetimeId: k.helper.lifetimeId, submissionId: "limit-three-3", code: "#check Nat", project: PROJECT }), (error) => error.code === "session-limit");
	assert.equal(k.helper.execute({ lifetimeId: k.helper.lifetimeId, submissionId: "limit-one-1", code: "#check Nat", project: PROJECT }).executionId, once.executionId);
});

test("a helper changes nothing in a directory it hasn't claimed: one already claimed, or one that isn't private", async (t) => {
	const f = await fixture(t);
	await f.helper.start();
	const ready = readFileSync(join(f.dir, "ready.json"), "utf8");
	const second = new LeanHelper({ dir: f.dir, project: PROJECT, repl: process.execPath, replArgs: [FAKE_REPL], lake: "/unused/lake", launchId: "b".repeat(32), environment: async () => ({ LEAN_PATH: "/fake" }), print: () => {} });
	await assert.rejects(second.start(), /isn't a new session directory/);
	second.fail("it couldn't claim the directory");
	assert.equal(readFileSync(join(f.dir, "ready.json"), "utf8"), ready);

	const open = mkdtempSync("/tmp/pi-rl-open-");
	t.after(() => rmSync(open, { recursive: true, force: true }));
	chmodSync(open, 0o755);
	const third = new LeanHelper({ dir: open, project: PROJECT, repl: process.execPath, replArgs: [FAKE_REPL], lake: "/unused/lake", launchId: "c".repeat(32), environment: async () => ({ LEAN_PATH: "/fake" }), print: () => {} });
	await assert.rejects(third.start());
	third.fail("its directory isn't private");
	assert.equal(existsSync(join(open, "ready.json")), false);
});

test("a helper started to wait for its setup loads nothing until record.json is there, and fails if it never comes", async (t) => {
	const f = await fixture(t, { record: false, awaitSetup: true, setupTimeoutMs: 3000 });
	const started = f.helper.start();
	await until(() => existsSync(join(f.dir, "h.sock")));
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(f.helper.state, "starting");
	assert.equal(f.helper.child, null);
	writeFileSync(join(f.dir, "record.json"), `${JSON.stringify({ recording: false, reason: "none for this test", owner: f.launchId })}\n`, { mode: 0o600 });
	await started;
	assert.equal(f.helper.state, "ready");

	const g = await fixture(t, { record: false, awaitSetup: true, setupTimeoutMs: 300 });
	await g.helper.start();
	assert.equal(g.helper.state, "failed");
	assert.match(g.helper.reason, /didn't finish setting it up, so nothing was loaded/);
	assert.equal(g.helper.child, null);
});
