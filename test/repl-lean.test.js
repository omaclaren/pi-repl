// The Lean session end to end, in an isolated tmux server: finding the project, Lean and the REPL; the
// session's start, cells, record, status, export and verified stop; and what's refused from another
// project. The REPL is the fake (helpers/fake-lean-repl.js); a real Lean is used in repl-integration's
// gated test.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { until } from "./helpers/repl-test-lfortran.js";
import { TOOLCHAIN, leanFixture, leanProject } from "./helpers/repl-test-lean.js";
import { exportLeanRecord, formatLeanExecution, leanStatus, sendLeanCode, startLeanRuntime, stopLeanSession } from "../shared/repl-lean.js";
import { LEAN_SEND_PATH, LEAN_SESSION_NAME, elanToolchainDir, findLeanProject, leanImports, normalizeLeanToolchain, preflightLean, readLeanSessionIdentity, stopVerifiedLeanSession } from "../shared/repl-lean-session.js";
import { readReplSessionRecord } from "../shared/repl-session-record.js";

const start = (f, options = {}) => startLeanRuntime({ tmux: f.tmux, cwd: f.project, shell: "/bin/sh", run: f.run, root: f.root, timeoutMs: 20_000, ...options });
const send = (f, code, options = {}) => sendLeanCode({ tmux: f.tmux, cwd: f.project, code, label: "Test", ...options });
const stop = (f, options = {}) => stopLeanSession({ tmux: f.tmux, cwd: f.project, root: f.root, ...options });

test("the project, its imports, lake and the repl are found before anything is made, and refused with reasons", async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	const inner = join(f.project, "Demo", "Deep");
	mkdirSync(inner, { recursive: true });
	assert.equal(findLeanProject(inner), f.project);
	assert.equal(findLeanProject(f.base), null);
	await assert.rejects(preflightLean({ cwd: f.base, shell: "/bin/sh", run: f.run }), /There's no Lean project at or above/);

	// Imports: the setting, even empty; else Mathlib for a direct dependency only.
	assert.deepEqual(leanImports(f.project, undefined), { imports: [], from: "the default (none)" });
	const withMathlib = leanProject(join(f.base, "with-mathlib"), { mathlib: true });
	assert.deepEqual(leanImports(withMathlib, undefined).imports, ["Mathlib"]);
	assert.deepEqual(leanImports(withMathlib, "").imports, []);
	assert.deepEqual(leanImports(f.project, " Foo.Bar  Baz ").imports, ["Foo.Bar", "Baz"]);
	// Each name goes on an import line of its own, so only module names are taken.
	assert.throws(() => leanImports(f.project, "Foo /etc/passwd"), /"\/etc\/passwd", which isn't a Lean module name/);
	assert.throws(() => leanImports(f.project, "Foo;Bar"), /isn't a Lean module name/);
	writeFileSync(join(f.base, "inherited.json"), "");
	const inherited = leanProject(join(f.base, "inherited"));
	writeFileSync(join(inherited, "lake-manifest.json"), JSON.stringify({ name: "x", packages: [{ name: "mathlib", inherited: true }] }));
	assert.deepEqual(leanImports(inherited, undefined).imports, []);

	const found = await preflightLean({ cwd: inner, shell: "/bin/sh", run: f.run, importsSetting: undefined });
	assert.equal(found.project, f.project);
	assert.equal(found.toolchain, TOOLCHAIN);
	assert.equal(found.lake, f.lake);
	assert.equal(found.repl, f.repl);
	assert.equal(found.replFrom, "the project's Lake environment");

	// PI_REPL_LEAN_REPL: absolute, executable, and built for the project's Lean.
	await assert.rejects(preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: "repl" }), /must be the absolute path/);
	await assert.rejects(preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: join(f.base, "nothing") }), /can't be resolved/);
	const checkout = join(f.base, "repl-checkout");
	mkdirSync(join(checkout, ".lake", "build", "bin"), { recursive: true });
	writeFileSync(join(checkout, ".lake", "build", "bin", "repl"), "#!/bin/sh\n", { mode: 0o700 });
	writeFileSync(join(checkout, "lean-toolchain"), "leanprover/lean4:v4.36.0\n");
	await assert.rejects(preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: join(checkout, ".lake", "build", "bin", "repl") }),
		/was built for leanprover\/lean4:v4\.36\.0, but .* uses leanprover\/lean4:v4\.37\.0-rc1/);
	writeFileSync(join(checkout, "lean-toolchain"), `${TOOLCHAIN}\n`);
	const configured = await preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: join(checkout, ".lake", "build", "bin", "repl") });
	assert.equal(configured.replFrom, "PI_REPL_LEAN_REPL");
	// elan's shorthand names the same toolchain.
	writeFileSync(join(checkout, "lean-toolchain"), "v4.37.0-rc1\n");
	assert.equal((await preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: join(checkout, ".lake", "build", "bin", "repl") })).replFrom, "PI_REPL_LEAN_REPL");
	// A repl Lake built as the project's dependency was built with the project's Lean, whatever its own lean-toolchain says.
	const dependency = join(f.project, ".lake", "packages", "repl");
	mkdirSync(join(dependency, ".lake", "build", "bin"), { recursive: true });
	writeFileSync(join(dependency, ".lake", "build", "bin", "repl"), "#!/bin/sh\n", { mode: 0o700 });
	writeFileSync(join(dependency, "lean-toolchain"), "leanprover/lean4:v4.36.0\n");
	assert.equal((await preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, configuredRepl: join(dependency, ".lake", "build", "bin", "repl") })).repl, join(dependency, ".lake", "build", "bin", "repl"));
	// Without a repl on Lake's PATH, the start says how to set one up.
	rmSync(f.repl);
	await assert.rejects(preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run }), /No built repl was found .* Build leanprover-community\/repl at the tag matching/);
});

test("a session starts in its project, runs cells from the last one kept, records them, and stops verified", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	const started = await start(f);
	assert.equal(started.details.ready, true, started.text);
	assert.match(started.text, /^Started the shared Lean session: pi-repl-lean\nProject: .*\nLean: leanprover\/lean4:v4\.37\.0-rc1; the REPL: .*repl \(from the project's Lake environment\)\.\nImports: none \(from the default \(none\)\)\./);
	assert.match(started.text, /Watch it \(view only\): tmux attach -r -t pi-repl-lean$/);
	// One window, the helper's, kept if it ends; Studio's paste marker set.
	const windows = await f.windows();
	assert.equal(windows.length, 1);
	assert.equal(windows[0][2], "on");
	assert.equal((await f.tmux(["show-options", "-qv", "-t", "=pi-repl-lean:", "@pi_repl_send_path"])).stdout.trim(), LEAN_SEND_PATH);
	assert.equal((await f.tmux(["show-options", "-qv", "-t", "=pi-repl-lean:", "@pi_repl_runtime"])).stdout.trim(), "lean");

	// Reused from the same project, even from inside it; refused from another.
	assert.equal((await start(f, { cwd: join(f.project) })).details.reused, true);
	await assert.rejects(start(f, { cwd: f.other }), /pi-repl-lean belongs to the Lean project .*project, not .*other; it was left alone/);

	const def = await send(f, "def f := 1", { requestId: "tool:lean-1", mode: "agent", label: "Claude Code" });
	assert.match(def.text, /^Lean kept the cell: later cells see what it declared\.\nRecorded as entry pi-repl:tool:lean-1\.\nExecution: [0-9a-f]{32}\n\nSubmitted code:\ndef f := 1\n\nOutput:\n\(no messages\)$/);
	const bad = await send(f, "theorem bad : False := FAIL");
	assert.match(bad.text, /^Lean reported an error, so nothing from the cell was kept; fix it and send it again\./);
	assert.match(bad.text, /error: unsolved goals\n {2}⊢ False\n\[Lean reported an error/);
	assert.match((await send(f, "theorem bad : True := trivial\n#check bad")).text, /info: bad : Type/);
	await assert.rejects(send(f, "import Mathlib"), /Lean takes imports only at the start of a session/);
	await assert.rejects(send(f, "#check f", { cwd: f.other }), /The Lean session belongs to the project .*project, not .*other; the cell wasn't sent/);

	// The helper writes the record from a thread of its own, so its entries follow the results.
	const recordId = (await f.tmux(["show-options", "-qv", "-t", "=pi-repl-lean:", "@pi_repl_record_id"])).stdout.trim();
	const identity = { sessionName: LEAN_SESSION_NAME, tmuxSessionId: (await f.tmux(["display-message", "-p", "-t", "=pi-repl-lean:", "#{session_id}"])).stdout.trim(), tmuxSessionCreatedAt: Number((await f.tmux(["display-message", "-p", "-t", "=pi-repl-lean:", "#{session_created}"])).stdout.trim()), runtime: "lean" };
	const settled = () => (readReplSessionRecord(recordId, identity)?.entries ?? []).filter((entry) => entry.status !== "sent");
	await until(() => settled().length === 3, { timeoutMs: 10_000, what: `3 settled entries (have ${JSON.stringify(readReplSessionRecord(recordId, identity)?.entries?.map((e) => [e.id, e.status]))})` });
	const entries = settled();
	const status = await leanStatus({ tmux: f.tmux, run: f.run });
	assert.match(status.text, /^Shared Lean session: pi-repl-lean\.\n- Project: .*\n- Imports: none\.\n- Ready: the imports loaded, and cells run from the last one Lean kept\. 3 cells so far\./);
	assert.match(status.text, /- The REPL's memory: \d+ MB \(PID \d+\)\./);
	assert.match(status.text, /The latest cell:\nLean kept the cell/);
	assert.match(status.text, /- Clean shared record: .* \(3 entries\)\./);
	assert.deepEqual(entries.map((entry) => [entry.label, entry.mode, entry.status]), [["Claude Code", "agent", "captured"], ["Test", "raw", "captured"], ["Test", "raw", "captured"]]);
	assert.equal(entries[0].id, "pi-repl:tool:lean-1");

	const exported = await exportLeanRecord({ tmux: f.tmux, cwd: f.base });
	assert.equal(exported.details.exported, true);
	assert.match(readFileSync(exported.details.path, "utf8"), /theorem bad : True := trivial/);

	// Stopped only from its project; then nothing of it is left.
	assert.match((await stop(f, { cwd: f.other })).text, /it wasn't stopped\. Stop it from that project\./);
	const dir = (await f.tmux(["show-options", "-qv", "-t", "=pi-repl-lean:", "@pi_repl_lean_dir"])).stdout.trim();
	const stopped = await stop(f);
	assert.match(stopped.text, /^Stopped the shared Lean session: pi-repl-lean\. Its helper and REPL exited/);
	assert.equal(stopped.details.verified, true);
	assert.equal(existsSync(dir), false);
	assert.deepEqual(await f.harness.owned(), []);
	assert.equal((await leanStatus({ tmux: f.tmux })).details.running, false);
});

test("imports that don't load: the start reports Lean's account, and the session takes no cells", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t, { env: { PI_REPL_LEAN_IMPORTS: "MissingModule" } });
	if (!f) return;
	process.env.PI_REPL_LEAN_IMPORTS = "MissingModule";
	t.after(() => { delete process.env.PI_REPL_LEAN_IMPORTS; });
	const started = await start(f);
	assert.equal(started.details.ready, false);
	assert.equal(started.details.state, "failed");
	assert.match(started.text, /The session isn't usable: The imports didn't load \(MissingModule\)\. Lean says:\n<stdin>:2:0: error: unknown module prefix 'MissingModule'/);
	await assert.rejects(send(f, "#check Nat"), /The Lean session isn't taking cells: The imports didn't load/);
	assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /- Not usable \(failed\): The imports didn't load/);
	assert.equal((await stop(f)).details.verified, true);
	assert.deepEqual(await f.harness.owned(), []);
});

/** pi-repl registered against the fixture, in its project: tmux goes to its server, other commands run in its environment. */
async function piFixture(t) {
	const f = leanFixture(t);
	if (!f) return null;
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const { randomUUID } = await import("node:crypto");
	const { defer } = await import("./helpers/repl-test-lfortran.js");
	const exec = promisify(execFile);
	const register = async () => {
		const tools = new Map(), commands = new Map(), notifications = [], messages = [], handlers = new Map();
		const pi = {
			registerTool: (tool) => tools.set(tool.name, tool),
			registerCommand: (name, definition) => commands.set(name, definition),
			on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
			sendMessage: (message, options) => messages.push({ message, options }),
			registerMessageRenderer: () => {},
			async exec(command, args, execOptions = {}) {
				if (command === "tmux") args = args.slice(1);
				try {
					const runOptions = { cwd: execOptions.cwd, env: f.env, timeout: execOptions.timeout, maxBuffer: 8 * 1024 * 1024 };
					const result = command === "tmux" ? await f.harness.run(args, runOptions) : await exec(command, args, runOptions);
					return { ...result, code: 0, killed: false };
				} catch (error) {
					return { stdout: error.stdout || "", stderr: error.stderr || error.message, code: error.code || 1, killed: Boolean(error.killed) };
				}
			},
		};
		(await import(`../index.ts?lean=${randomUUID()}`)).default(pi);
		const ctx = { cwd: f.project, hasUI: true, ui: { notify: (message, level) => notifications.push({ message, level }) } };
		const tool = (name, params, cwd = f.project) => tools.get(name).execute(randomUUID(), params, undefined, undefined, { ...ctx, cwd });
		const repl = async (args) => {
			const before = notifications.length;
			await commands.get("repl").handler(args, ctx);
			return notifications.slice(before);
		};
		const fire = async (event, payload = {}) => {
			for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
		};
		return { tool, repl, messages, fire, given: (...texts) => fire("before_provider_request", { payload: { model: "test", messages: texts.map((text) => ({ role: "user", content: [{ type: "text", text }] })) } }) };
	};
	const previousShell = process.env.SHELL;
	process.env.SHELL = "/bin/sh";
	defer(t, () => { if (previousShell === undefined) delete process.env.SHELL; else process.env.SHELL = previousShell; });
	const agent = await register();
	defer(t, () => agent.repl("stop lean"));
	return { ...f, agent, register };
}

const shownText = (result) => result.content.map((part) => part.text).join("");

test("through pi-repl's tools and /repl: start, send, the report of others' cells, status, history, attach and stop", { timeout: 90_000 }, async (t) => {
	// Set where Pi and the session run; the fake lake refuses to run with either, so no Lake call is given them.
	const selectors = { LAKE_OVERRIDE_LEAN: process.env.LAKE_OVERRIDE_LEAN, ELAN_TOOLCHAIN: process.env.ELAN_TOOLCHAIN };
	Object.assign(process.env, { LAKE_OVERRIDE_LEAN: "true", ELAN_TOOLCHAIN: "leanprover/lean4:v4.0.0" });
	t.after(() => { for (const [name, value] of Object.entries(selectors)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
	const f = await piFixture(t);
	if (!f) return;
	const { agent } = f;
	const started = await agent.tool("repl_start", { runtime: "lean", timeoutMs: 20_000 });
	assert.equal(started.details.ready, true, shownText(started));
	const first = shownText(await agent.tool("repl_send", { code: "def f := 1", target: "lean" }));
	assert.match(first, /^Lean kept the cell: later cells see what it declared\.\nRecorded as entry pi-repl:tool:[0-9a-f-]{36}\.\n/);
	await agent.given(first);
	// Another agent's Lean cell is told with this agent's next result; its own aren't told back.
	const other = await f.register();
	// A new agent is told the session's recent entries: the first agent's.
	assert.match(shownText(await other.tool("repl_send", { code: "def g := 2", target: "lean" })), /^Recorded REPL activity[\s\S]*```lean\ndef f := 1\n```[\s\S]*\n\nLean kept the cell/);
	const told = shownText(await agent.tool("repl_send", { code: "#check g", target: "lean" }));
	assert.match(told, /^Recorded REPL activity[\s\S]*pi-repl-lean \(Lean\), since this conversation was last shown it:\n\n\[entry pi-repl:tool:[^\]]*\]\n```lean\ndef g := 2\n```/);
	assert.doesNotMatch(told, /```lean\ndef f := 1\n```/);
	assert.match(told, /Output:\n1:0 info: g : Type$/);
	// From another project, nothing is sent.
	await assert.rejects(agent.tool("repl_send", { code: "#check f", target: "lean" }, f.other), /belongs to the project .*project, not .*other/);

	const status = shownText(await agent.tool("repl_status", { target: "lean" }));
	assert.match(status, /Shared Lean session: pi-repl-lean\.\n- Project: /);
	const lookedUp = shownText(await agent.tool("repl_status", { target: "lean", execution: /Execution: ([0-9a-f]{32})/.exec(told)[1] }));
	assert.match(lookedUp, /^Lean kept the cell[\s\S]*Output:\n1:0 info: g : Type$/);
	assert.match(shownText(await agent.tool("repl_status", {})), /Shared Lean session: pi-repl-lean\./);
	assert.match(shownText(await agent.tool("repl_history", { runtime: "lean" })), /^pi-repl-lean's record, lifetime [\s\S]*\n- pi-repl:tool:[0-9a-f-]{36} · Pi · captured · /);

	// /repl lean reuses it; attach is view-only; /repl send lean posts the person's cell.
	assert.match((await agent.repl("lean"))[0].message, /already running; reused without restarting it/);
	const attach = (await agent.repl("attach lean"))[0].message;
	assert.match(attach, /\ntmux attach -r -t pi-repl-lean\nIt's view only/);
	await agent.repl("send lean\n#eval 2 + 2");
	assert.match(agent.messages.at(-1).message.content, /\/repl send to pi-repl-lean[\s\S]*1:0 info: 4/);
	assert.match((await agent.repl("status lean"))[0].message, /4 cells so far/);

	const stopped = (await agent.repl("stop lean"))[0];
	assert.equal(stopped.level, "info", stopped.message);
	assert.match(stopped.message, /^Stopped the shared Lean session: pi-repl-lean\./);
	assert.deepEqual(await f.harness.owned(), []);
});

// A real Lean, on a machine set up for it: a small Lean project, and a repl built for its version (newmac's
// ~/lean-repl-check: `plain` and `repl/.lake/build/bin/repl`), and optionally a Mathlib project (`mathcheck`).
const optionalRuntimes = new Set((process.env.PI_REPL_TEST_RUNTIMES || "").split(","));
const REAL_LEAN = (optionalRuntimes.has("all") || optionalRuntimes.has("lean"))
	? { project: process.env.PI_REPL_LEAN_TEST_PROJECT, repl: process.env.PI_REPL_LEAN_TEST_REPL, mathlib: process.env.PI_REPL_LEAN_TEST_MATHLIB_PROJECT }
	: {};
const realSkip = REAL_LEAN.project && REAL_LEAN.repl ? false : "set PI_REPL_TEST_RUNTIMES=lean, PI_REPL_LEAN_TEST_PROJECT and PI_REPL_LEAN_TEST_REPL";

/** The fixture without its fake lake, so the start finds Lean's own in ~/.elan; elan finds its toolchains by ELAN_HOME. */
async function realLeanFixture(t) {
	const { homedir } = await import("node:os");
	const f = leanFixture(t, { env: { ELAN_HOME: join(homedir(), ".elan") } });
	if (!f) return null;
	rmSync(f.lake);
	process.env.PI_REPL_LEAN_REPL = REAL_LEAN.repl;
	t.after(() => { delete process.env.PI_REPL_LEAN_REPL; delete process.env.PI_REPL_LEAN_IMPORTS; });
	return f;
}

test("a real Lean: cells, a failed theorem fixed under its name, a goal, a failed import with Lean's account, and a verified stop", { timeout: 300_000, skip: realSkip }, async (t) => {
	const f = await realLeanFixture(t);
	if (!f) return;
	const cwd = REAL_LEAN.project;
	const started = await startLeanRuntime({ tmux: f.tmux, cwd, shell: "/bin/sh", run: f.run, root: f.root, timeoutMs: 120_000 });
	assert.equal(started.details.ready, true, started.text);
	const send = (code) => sendLeanCode({ tmux: f.tmux, cwd, code, timeoutMs: 60_000 });
	assert.match((await send("def f (n : Nat) : Nat := n ^ 2 + 1\n#eval f 7")).text, /^Lean kept the cell[\s\S]*Output:\n2:0 info: 50$/);
	const failed = await send("theorem bad : False := by trivial");
	assert.match(failed.text, /^Lean reported an error, so nothing from the cell was kept[\s\S]*1:\d+ error: [\s\S]*\[Lean reported an error, so nothing from this cell was kept/);
	assert.match((await send("theorem bad : True := trivial\n#check bad")).text, /^Lean kept the cell[\s\S]*info: bad : True$/);
	const goal = await send("example (a b : Nat) (h : a ≤ b) : a + 1 ≤ b + 1 := by\n  sorry");
	assert.match(goal.text, /2:2 goal \(proof state \d+\):\n {2}a b : Nat\n {2}h : a ≤ b\n {2}⊢ a \+ 1 ≤ b \+ 1/);
	assert.match(goal.text, /\[Kept, with `sorry`/);
	await assert.rejects(send("import Lean"), /Lean takes imports only at the start of a session/);
	assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /- The REPL's memory: \d+ MB/);
	const dir = (await f.tmux(["show-options", "-qv", "-t", "=pi-repl-lean:", "@pi_repl_lean_dir"])).stdout.trim();
	const replPid = Number(readFileSync(join(dir, "kernel.pid"), "utf8"));
	const stopped = await stopLeanSession({ tmux: f.tmux, cwd, root: f.root });
	assert.equal(stopped.details.verified, true, stopped.text);
	assert.throws(() => process.kill(replPid, 0), { code: "ESRCH" }, "the REPL has exited");

	process.env.PI_REPL_LEAN_IMPORTS = "MissingModule";
	const missing = await startLeanRuntime({ tmux: f.tmux, cwd, shell: "/bin/sh", run: f.run, root: f.root, timeoutMs: 120_000 });
	assert.equal(missing.details.state, "failed", missing.text);
	assert.match(missing.text, /The imports didn't load \(MissingModule\)\. Lean says:\n[\s\S]*MissingModule/);
	assert.equal((await stopLeanSession({ tmux: f.tmux, cwd, root: f.root })).details.verified, true);
});

test("a real Lean with Mathlib: imported by default for a project that requires it, and a goal", { timeout: 600_000, skip: realSkip || (REAL_LEAN.mathlib ? false : "set PI_REPL_LEAN_TEST_MATHLIB_PROJECT") }, async (t) => {
	const f = await realLeanFixture(t);
	if (!f) return;
	const cwd = REAL_LEAN.mathlib;
	const began = Date.now();
	const started = await startLeanRuntime({ tmux: f.tmux, cwd, shell: "/bin/sh", run: f.run, root: f.root, timeoutMs: 120_000 });
	assert.equal(started.details.ready, true, started.text);
	assert.deepEqual(started.details.imports, ["Mathlib"]);
	t.diagnostic(`Mathlib loaded in ${((Date.now() - began) / 1000).toFixed(1)} s`);
	const goal = await sendLeanCode({ tmux: f.tmux, cwd, code: "example (x : ℝ) (h : 0 ≤ x) : Real.sqrt (x ^ 2) = x := by\n  sorry\n#check Real.sqrt", timeoutMs: 60_000 });
	assert.match(goal.text, /goal \(proof state \d+\):\n {2}x : ℝ\n {2}h : 0 ≤ x\n {2}⊢ √\(x \^ 2\) = x/);
	assert.match(goal.text, /info: Real\.sqrt \(x : ℝ\) : ℝ/);
	t.diagnostic((await leanStatus({ tmux: f.tmux, run: f.run })).text.split("\n").find((line) => line.includes("memory")) ?? "");
	assert.equal((await stopLeanSession({ tmux: f.tmux, cwd, root: f.root })).details.verified, true);
});

test("nothing is installed or fetched: the project's toolchain must be installed and its dependencies checked out, and elan's proxy is never run", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	// lake as elan's proxy, a link to elan, which installs a missing toolchain when it runs, or uses another
	// that an override chooses. The session runs the installed toolchain's own lake instead.
	const elanHome = join(f.base, "elan-home");
	const preflight = (options = {}) => preflightLean({ cwd: f.project, shell: "/bin/sh", run: f.run, importsSetting: "", elanHome, ...options });
	const toolchainDir = join(elanHome, "toolchains", "leanprover--lean4---v4.37.0-rc1");
	const ownLake = join(toolchainDir, "bin", "lake");
	const state = join(elanHome, "dump-state.json");
	mkdirSync(join(elanHome, "bin"), { recursive: true });
	const fakeLake = readFileSync(f.lake, "utf8");
	rmSync(f.lake);
	// A fake elan whose `dump-state --no-net` prints dump-state.json, and which fails without it.
	writeFileSync(join(elanHome, "bin", "elan"), `#!/bin/sh\n[ -n "\${ELAN_TOOLCHAIN:-}" ] && { echo "fake elan: ELAN_TOOLCHAIN chose the toolchain" >&2; exit 1; }\n[ "$1 $2" = "dump-state --no-net" ] && [ -f '${state}' ] && exec cat '${state}'\nexit 1\n`, { mode: 0o700 });
	symlinkSync(join(elanHome, "bin", "elan"), f.lake);
	const dumpState = (fields) => writeFileSync(state, JSON.stringify({ elan_version: { current: "4.5.0" }, toolchains: {
		installed: [], default: null, active_override: { unresolved: {}, reason: { ToolchainFile: join(f.project, "lean-toolchain") } }, resolved_active: { live: { Ok: "leanprover/lean4:v4.37.0-rc1" } }, ...fields,
	} }));
	// Without dump-state, by elan's name for the toolchain.
	await assert.rejects(preflight(), /The project's Lean, leanprover\/lean4:v4\.37\.0-rc1, isn't installed, and elan would download it\. Install it yourself \(`elan toolchain install leanprover\/lean4:v4\.37\.0-rc1`\)/);
	mkdirSync(join(toolchainDir, "bin"), { recursive: true });
	writeFileSync(ownLake, fakeLake, { mode: 0o700 });
	assert.equal((await preflight()).lake, ownLake);
	writeFileSync(join(f.project, "lean-toolchain"), "4.37.0-rc1\n");
	assert.equal((await preflight()).lake, ownLake);
	// With dump-state: what elan resolves the project's lean-toolchain to, installed where elan says.
	dumpState({ installed: [] });
	await assert.rejects(preflight(), /isn't installed, and elan would download it/);
	dumpState({ installed: [{ resolved_name: "leanprover/lean4:v4.37.0-rc1", path: toolchainDir }] });
	assert.equal((await preflight()).lake, ownLake);
	// Asked without ELAN_TOOLCHAIN (the fake elan refuses it): its answer, here another directory, is taken.
	const elsewhere = join(elanHome, "elsewhere");
	mkdirSync(join(elsewhere, "bin"), { recursive: true });
	writeFileSync(join(elsewhere, "bin", "lake"), fakeLake, { mode: 0o700 });
	dumpState({ installed: [{ resolved_name: "leanprover/lean4:v4.37.0-rc1", path: elsewhere }] });
	process.env.ELAN_TOOLCHAIN = "leanprover/lean4:v4.0.0";
	try {
		assert.equal((await preflight()).lake, join(elsewhere, "bin", "lake"));
	} finally {
		delete process.env.ELAN_TOOLCHAIN;
	}
	dumpState({ installed: [{ resolved_name: "leanprover/lean4:v4.37.0-rc1", path: toolchainDir }], active_override: { reason: { OverrideDB: f.project } } });
	await assert.rejects(preflight(), /elan is set to choose the toolchain in .* another way .*OverrideDB/);
	dumpState({ resolved_active: { live: { Err: "Cannot resolve the stable channel under `--no-net`" } } });
	await assert.rejects(preflight(), /elan can't resolve the project's Lean, .* without the network \(Cannot resolve the stable channel/);
	rmSync(state);

	// Lake fetches a dependency that's missing or at another revision than the manifest's.
	const manifest = (packages) => writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages }));
	const dep = join(f.project, ".lake", "packages", "dep");
	manifest([{ type: "git", name: "dep", rev: "0".repeat(40), url: "https://example.invalid/dep", inherited: false }]);
	await assert.rejects(preflight(), /dependencies aren't all checked out at the revisions its lake-manifest\.json names \(dep\), so Lake would fetch them/);
	mkdirSync(dep, { recursive: true });
	const git = (...args) => spawnSync("git", ["-C", dep, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { env: { ...f.env, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" });
	assert.equal(git("init", "-q").status, 0);
	assert.equal(git("commit", "-q", "--allow-empty", "-m", "dep").status, 0);
	await assert.rejects(preflight(), /\(dep\), so Lake would fetch them/);
	manifest([{ type: "git", name: "dep", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep", inherited: false }]);
	await preflight();
	// Lake reads manifests before version 7 in their own form, and so does the check.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: 6, name: "demo", packagesDir: ".lake/packages", packages: [{ git: { name: "dep", opts: {}, inherited: false, url: "https://example.invalid/dep", rev: "2".repeat(40) } }] }));
	await assert.rejects(preflight(), /\(dep\), so Lake would fetch them/);
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: 6, name: "demo", packagesDir: ".lake/packages", packages: [{ git: { name: "dep", opts: {}, inherited: false, url: "https://example.invalid/dep", rev: git("rev-parse", "HEAD").stdout.trim() } }] }));
	await preflight();
	// What it can't read as Lake would, it refuses.
	for (const [manifest, said] of [
		[{ name: "demo", packages: [{ type: "git", name: "dep", rev: "x" }] }, /has no version \(from 0\.5\.0 to 1\.x\) the session can check/],
		[{ version: "1.1.0", name: "demo", packages: [{ type: "svn", name: "dep" }] }, /package entry 1 isn't one the session can read/],
		[{ version: 6, name: "demo", packages: [{ type: "git", name: "dep", rev: "x" }] }, /package entry 1 isn't one the session can read \(it takes \{ git: \{ name, rev, … \} \}/],
		[{ version: "1.1.0", name: "demo", packages: [{ type: "git", name: "dep", rev: "x", url: "https://example.invalid/dep" }] }, /doesn't say where Lake keeps the project's packages/],
	]) {
		writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify(manifest));
		await assert.rejects(preflight(), said);
	}
	// What an entry holds isn't repeated: a git URL can carry credentials.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages: [{ kind: "git", name: "dep", url: "https://user:s3cret@example.invalid/dep" }] }));
	await assert.rejects(preflight(), (error) => /package entry 1 isn't one the session can read/.test(error.message) && !error.message.includes("s3cret"));
	manifest([{ type: "git", name: "dep", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep", inherited: false }]);
	// An absolute packagesDir is where Lake looks, as it is here.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: join(f.project, ".lake", "packages"), packages: [{ type: "git", name: "dep", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep" }] }));
	await preflight();
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: join(f.base, "elsewhere-packages"), packages: [{ type: "git", name: "dep", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep" }] }));
	await assert.rejects(preflight(), /\(dep\), so Lake would fetch them/);
	// A package's directory needs its own .git: one inside another checkout would be cloned by Lake.
	mkdirSync(join(dep, "sub"));
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages/dep", packages: [{ type: "git", name: "sub", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/sub" }] }));
	await assert.rejects(preflight(), /\(sub\), so Lake would fetch them/);
	// Lake's quoted names: «dep» is the package dep, in the directory dep.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages: [{ type: "git", name: "«dep»", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep" }] }));
	await preflight();
	// An inherited GIT_DIR doesn't choose the repository checked: the package's own is.
	const other = join(f.base, "other-repo");
	mkdirSync(other);
	const otherGit = (...args) => spawnSync("git", ["-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { env: { ...f.env, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" });
	assert.equal(otherGit("init", "-q").status, 0);
	assert.equal(otherGit("commit", "-q", "--allow-empty", "-m", "other").status, 0);
	manifest([{ type: "git", name: "dep", rev: otherGit("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep", inherited: false }]);
	process.env.GIT_DIR = join(other, ".git");
	try {
		await assert.rejects(preflight(), /\(dep\), so Lake would fetch them/);
	} finally {
		delete process.env.GIT_DIR;
	}
	// Two packages Lake tells apart, «Model.Core» and Model.Core, in one directory: neither can be checked.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages: [
		{ type: "git", name: "«Model.Core»", rev: "3".repeat(40), url: "https://example.invalid/core" },
		{ type: "path", name: "Model.Core", dir: "core", inherited: false },
	] }));
	await assert.rejects(preflight(), /names two packages that Lake keeps in one directory \(Model\.Core\)/);
	// Lake keeps Model.1, with a number, apart from Model.«1», with text, in one directory: a number isn't checked past.
	writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages: [
		{ type: "git", name: "Model.1", rev: "3".repeat(40), url: "https://example.invalid/model" },
		{ type: "path", name: "Model.«1»", dir: "model", inherited: false },
	] }));
	await assert.rejects(preflight(), /package entry 1 has a name the session can't check \(a number as a component/);
	// A manifest that isn't JSON isn't quoted.
	writeFileSync(join(f.project, "lake-manifest.json"), '{ "packages": [ { "url": "https://user:s3cret@example.invalid/dep" ');
	await assert.rejects(preflight(), (error) => /lake-manifest\.json isn't valid JSON; nothing was started/.test(error.message) && !error.message.includes("s3cret"));
	// Nor is a rejected name or version repeated.
	for (const manifest of [
		{ version: "1.1.0", name: "demo", packagesDir: ".lake/packages", packages: [{ type: "git", name: "https://user:s3cret@example.invalid/dep", rev: "x", url: "https://example.invalid/dep" }] },
		{ version: { url: "https://user:s3cret@example.invalid" }, name: "demo", packagesDir: ".lake/packages", packages: [{ type: "git", name: "dep", rev: "x", url: "https://example.invalid/dep" }] },
	]) {
		writeFileSync(join(f.project, "lake-manifest.json"), JSON.stringify(manifest));
		await assert.rejects(preflight(), (error) => !error.message.includes("s3cret"));
	}
	manifest([{ type: "git", name: "dep", rev: git("rev-parse", "HEAD").stdout.trim(), url: "https://example.invalid/dep", inherited: false }]);
	// The workspace's package overrides take the place of the manifest's entries.
	writeFileSync(join(f.project, ".lake", "package-overrides.json"), JSON.stringify({ version: "1.1.0", packages: [{ type: "git", name: "dep", rev: "1".repeat(40), url: "https://example.invalid/dep" }] }));
	await assert.rejects(preflight(), /\(dep\), so Lake would fetch them/);
	writeFileSync(join(f.project, ".lake", "package-overrides.json"), "not JSON");
	await assert.rejects(preflight(), /package-overrides\.json isn't a list of packages the session can check/);
	rmSync(join(f.project, ".lake", "package-overrides.json"));
	await preflight();
	// Without a manifest, Lake resolves and fetches what the lakefile requires, in either TOML form.
	rmSync(join(f.project, "lake-manifest.json"));
	await preflight();
	for (const requires of ['[[require]]\nname = "dep"\n', 'require = [{ name = "dep", git = "https://example.invalid/dep" }]\n']) {
		writeFileSync(join(f.project, "lakefile.toml"), `name = "demo"\n\n${requires}`);
		await assert.rejects(preflight(), /has dependencies but no lake-manifest\.json, so Lake would fetch them/);
	}
});

test("toolchain names are elan's: its default origin, a v before a version number, and lean4's nightlies", () => {
	assert.equal(normalizeLeanToolchain("v4.37.0-rc1"), "leanprover/lean4:v4.37.0-rc1");
	assert.equal(normalizeLeanToolchain("4.37.0-rc1"), "leanprover/lean4:v4.37.0-rc1");
	assert.equal(normalizeLeanToolchain("leanprover/lean4:4.37.0"), "leanprover/lean4:v4.37.0");
	assert.equal(normalizeLeanToolchain("nightly-2026-01-01"), "leanprover/lean4-nightly:nightly-2026-01-01");
	assert.equal(normalizeLeanToolchain("leanprover/lean4:nightly-2026-01-01"), "leanprover/lean4-nightly:nightly-2026-01-01");
	assert.equal(normalizeLeanToolchain("leanprover/lean4-pr-releases:pr-release-123"), "leanprover/lean4-pr-releases:pr-release-123");
	assert.equal(elanToolchainDir(normalizeLeanToolchain("nightly-2026-01-01")), "leanprover--lean4-nightly---nightly-2026-01-01");
});

test("a start leaves alone a session another project's start was making, and a stop stops only the session it checked", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	// Another start's session, which doesn't name its project yet.
	await f.tmux(["new-session", "-d", "-s", LEAN_SESSION_NAME, "sleep 600", ";", "set-option", "-q", "-t", `=${LEAN_SESSION_NAME}:`, "@pi_repl_runtime", "lean"]);
	const starting = start(f, { timeoutMs: 10_000 });
	await new Promise((resolve) => setTimeout(resolve, 300));
	const pane = (await f.tmux(["display-message", "-p", "-t", `=${LEAN_SESSION_NAME}:`, "#{pane_id}"])).stdout.trim();
	for (const [name, value] of [["@pi_repl_lean_owner", "d".repeat(32)], ["@pi_repl_lean_dir", join(f.base, "elsewhere")], ["@pi_repl_lean_project", f.other], ["@pi_repl_lean_helper_pane", pane]]) {
		await f.tmux(["set-option", "-q", "-t", `=${LEAN_SESSION_NAME}:`, name, value]);
	}
	await assert.rejects(starting, /pi-repl-lean belongs to the Lean project .*other, not .*project; it was left alone/);
	await f.tmux(["kill-session", "-t", `=${LEAN_SESSION_NAME}:`]);

	assert.equal((await start(f)).details.ready, true);
	const checked = await readLeanSessionIdentity(f.tmux);
	assert.equal((await stop(f)).details.verified, true);
	assert.equal((await start(f, { cwd: f.other })).details.ready, true);
	await assert.rejects(stopVerifiedLeanSession({ tmux: f.tmux, root: f.root, expected: checked }), /ended or changed before shutdown; no processes were signalled/);
	assert.equal((await leanStatus({ tmux: f.tmux, run: f.run })).details.project, f.other);
	assert.equal((await stop(f, { cwd: f.other })).details.verified, true);
	assert.deepEqual(await f.harness.owned(), []);
});

test("status and export read the record only from the directory the session bound, and change nothing", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	assert.equal((await start(f)).details.ready, true);
	await send(f, "def f := 1");
	const recordPath = (await leanStatus({ tmux: f.tmux, run: f.run })).details.recordPath;
	const root = dirname(recordPath);
	const moved = `${root}.moved`;
	renameSync(root, moved);
	t.after(() => rmSync(moved, { recursive: true, force: true }));
	assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /- Clean shared record: not read: its record directory, .*, has gone or been replaced since the session started\./);
	assert.equal(existsSync(root), false);
	assert.match((await exportLeanRecord({ tmux: f.tmux, cwd: f.base })).text, /has no clean record to export: it wasn't read: its record directory/);
	// Another directory in its place isn't the one the session bound: nothing is read from it or written to it.
	mkdirSync(root, { mode: 0o700 });
	assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /not read: its record directory/);
	assert.match((await send(f, "#check f")).text, /\nNot recorded: entry pi-repl:lean:[0-9a-f]{32} couldn't be written \(the record directory .* has gone or been replaced since the session started\)\.\n/);
	assert.deepEqual(readdirSync(root), []);
	rmSync(root, { recursive: true });
	renameSync(moved, root);
	assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /- Clean shared record: .* \(1 entries\)\./);
	// A client with another temporary directory has another record directory, so it doesn't read this one.
	const own = process.env.TMPDIR;
	process.env.TMPDIR = join(f.base, "elsewhere-tmp");
	try {
		mkdirSync(process.env.TMPDIR);
		assert.match((await leanStatus({ tmux: f.tmux, run: f.run })).text, /- Clean shared record: not read: pi-repl-lean's shared record is in a different or replaced record directory, not this terminal's/);
	} finally {
		process.env.TMPDIR = own;
	}
	assert.equal((await stop(f)).details.verified, true);
});

test("a result says whether its cell was recorded, and doesn't name an entry that won't be written", () => {
	const base = { executionId: "e".repeat(32), state: "completed", kept: true, output: "(no messages)" };
	const line = (snapshot) => formatLeanExecution({ ...base, ...snapshot }, { entryId: "pi-repl:tool:x" }).split("\n")[1];
	assert.equal(line({ record: "written" }), "Recorded as entry pi-repl:tool:x.");
	assert.equal(line({ record: "failed", recordError: "the disk is full" }), "Not recorded: entry pi-repl:tool:x couldn't be written (the disk is full).");
	assert.equal(line({ record: "pending" }), "To be recorded as entry pi-repl:tool:x; the write isn't confirmed yet.");
	assert.equal(line({ record: "pending", state: "running" }), "To be recorded as entry pi-repl:tool:x when it settles.");
	// Each names the entry as the agent's own send is known by (index.ts's ownEntryText).
	for (const record of ["written", "failed", "pending"]) assert.match(line({ record }), /\bentry pi-repl:tool:x\b/);
	assert.equal(line({ record: "off", recordError: null }), "Not recorded: this session has no shared record.");
});

test("a start whose caller stops waiting at once still loads: the helper goes ahead once the start has set it up", { timeout: 60_000 }, async (t) => {
	const f = leanFixture(t);
	if (!f) return;
	const started = await start(f, { timeoutMs: 1 });
	assert.equal(started.details.created, true);
	assert.match(started.text, /It keeps loading/);
	await until(async () => (await leanStatus({ tmux: f.tmux, run: f.run })).details.helper === "ready", { timeoutMs: 20_000, what: "the session to be ready" });
	assert.match((await send(f, "#check Nat")).text, /^Lean kept the cell/);
	assert.equal((await stop(f)).details.verified, true);
	assert.deepEqual(await f.harness.owned(), []);
});
