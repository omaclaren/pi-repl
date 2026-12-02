// The lfortran runtime through pi-repl's own tools and /repl command, against
// an isolated tmux server and the fake lfortran, or PI_REPL_LFORTRAN.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { answerLfortranInput, formatExecution, lfortranStatus, sendLfortranCode, startLfortranRuntime } from "../shared/repl-lfortran.js";
import { readSessionIdentity } from "../shared/repl-jupyter-session.js";
import { REAL_LFORTRAN, defer, lfortranFixture, until } from "./helpers/repl-test-lfortran.js";

const exec = promisify(execFile);
const TOKEN = /token='([0-9a-f]{32})'/;

/** pi-repl registered against the fixture: tmux goes to its server, other commands run in its environment. */
async function piFixture(t, options = {}) {
	const f = lfortranFixture(t, options);
	if (!f) return null;
	const tools = new Map(), commands = new Map(), notifications = [], messages = [], renderers = new Map(), handlers = new Map();
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, definition) => commands.set(name, definition),
		on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		sendMessage: (message, options) => messages.push({ message, options }),
		registerMessageRenderer: (customType, renderer) => renderers.set(customType, renderer),
		async exec(command, args, execOptions = {}) {
			if (command === "tmux") {
				assert.equal(args[0], "-u", `tmux without -u: ${args.join(" ")}`);
				args = args.slice(1);
			}
			try {
				const runOptions = { cwd: execOptions.cwd, env: f.env, timeout: execOptions.timeout, maxBuffer: 8 * 1024 * 1024 };
				const result = command === "tmux" ? await f.harness.run(args, runOptions) : await exec(command, args, runOptions);
				return { ...result, code: 0, killed: false };
			} catch (error) {
				return { stdout: error.stdout || "", stderr: error.stderr || error.message, code: error.code || 1, killed: Boolean(error.killed) };
			}
		},
	};
	const ctx = { cwd: f.base, hasUI: true, ui: { notify: (message, level) => notifications.push({ message, level }) } };
	const previousShell = process.env.SHELL;
	process.env.SHELL = "/bin/sh";
	defer(t, () => { if (previousShell === undefined) delete process.env.SHELL; else process.env.SHELL = previousShell; });
	const module = await import(`../index.ts?lfortran=${randomUUID()}`);
	module.default(pi);
	const tool = (name, params, signal) => tools.get(name).execute(randomUUID(), params, signal, undefined, ctx);
	// Pi's events, as Pi fires them for this registration.
	const fire = async (event, payload = {}) => {
		const results = [];
		for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, ctx));
		return results;
	};
	const repl = async (args) => {
		const before = notifications.length;
		await commands.get("repl").handler(args, ctx);
		return notifications.slice(before);
	};
	// Whatever a test leaves running is stopped, through the verified stop.
	defer(t, () => repl("stop lfortran"));
	return {
		...f, tools, notifications, messages, ctx, pi, module,
		// A posted message as Pi renders it, without colours, its lines trimmed; none is wider than `width`.
		shown(message, width = 100) {
			const plain = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
			const lines = renderers.get(message.customType)(message, { expanded: false, outputPad: 1 }, plain).render(width);
			for (const line of lines) assert.ok(visibleWidth(line) <= width, `wider than ${width}: ${JSON.stringify(line)}`);
			return lines.map((line) => line.trim()).filter(Boolean);
		},
		start: (params = {}) => tool("repl_start", { runtime: "lfortran", timeoutMs: 30_000, ...params }),
		send: (code, params = {}, signal) => tool("repl_send", { code, target: "lfortran", ...params }, signal),
		input: (token, text, params = {}, signal) => tool("repl_input", { token, text, ...params }, signal),
		status: (params = {}) => tool("repl_status", params),
		tool,
		repl,
		fire,
		// What the model is given next: a provider request holding these texts, as Pi's before_provider_request shows it.
		given: (...texts) => fire("before_provider_request", { payload: { model: "test", messages: texts.map((text) => ({ role: "user", content: [{ type: "text", text }] })) } }),
	};
}

const text = (result) => result.content.map((part) => part.text).join("");

test("/repl parses lfortran and input, keeping an answer's text exactly", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	assert.match((await f.repl("input"))[0].message, /Usage: \/repl input <text>, or \/repl input <token> <text>/);
	assert.match((await f.repl("status lfortran"))[0].message, /No shared LFortran session is running/);
	assert.match((await f.repl("help"))[0].message, /\/repl lfortran[\s\S]*\/repl input <text>/);
	// The agent isn't shown the person's pane, but is told of the cells run at its prompt, which the helper records.
	const [attach] = await f.repl("attach lfortran");
	assert.match(attach.message, /^tmux attach -t pi-repl-lfortran$/m);
	assert.match(attach.message, /The cells you run there are recorded under your name\.\nOther clients' entries in the shared record, with their code, output, notes and names, go to the agent/);
	assert.doesNotMatch(attach.message, /Pane text/);
	assert.ok(f.tools.has("repl_input"));
	assert.ok(f.tools.get("repl_start").parameters.properties.runtime.enum.includes("lfortran"));
	await assert.rejects(f.send("print:x"), /No shared LFortran session is running/);
});

test("/repl send lfortran runs the code below it, and a READ it asks is answered with /repl input", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	assert.match((await f.repl("send lfortran\nprint:x"))[0].message, /No shared LFortran session is running/);
	await f.start();
	assert.deepEqual(await f.repl("send lfortran\nprint:hello"), []);
	const [{ message, options }] = f.messages;
	assert.equal(message.customType, "pi-repl-send");
	assert.equal(message.display, true);
	assert.deepEqual(options, { triggerTurn: false });
	assert.match(message.content, /^\/repl send to pi-repl-lfortran:\n\n```\nCompleted\.\nExecution: [0-9a-f]{32}\n\nSubmitted code:\nprint:hello\n\nOutput:\nhello\n```$/);
	// The person sees what came of it, the code and the output, without the execution's ID.
	assert.deepEqual(f.shown(message), ["/repl send · pi-repl-lfortran  completed", "print:hello", "hello"]);
	// A long output shows its end, and names the file with all of it; a short one names none.
	const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
	await f.repl(`send lfortran\nprint:${lines.join("\n")}`);
	const long = f.shown(f.messages.at(-1).message, 200);
	assert.deepEqual(long.slice(-14, -1), ["… 288 earlier line(s) (ctrl+o to expand)", ...lines.slice(-12)], long.join("\n"));
	assert.match(long.at(-1), /^The full output (is in|is being written to) \/.*\.txt\.$/);

	// A READ is answered without its token, and the answer is shown with what came of it.
	await f.repl("send LFortran\nread");
	const reading = f.messages.at(-1).message.content;
	// The hint is pi-repl's, after the result's fence, so a host can reword it without touching the cell's output.
	assert.ok(reading.endsWith("\n```\n\nTo answer it from here: /repl input <text>"), reading);
	assert.deepEqual(f.shown(f.messages.at(-1).message), ["/repl send · pi-repl-lfortran  waiting for input: its READ asks \"? \"", "read", "(no output)", "Answer it with /repl input <text>"]);
	assert.ok(f.shown(f.messages.at(-1).message, 24).length > 4, "it wraps within a narrow terminal");
	await f.repl("input 7");
	assert.match(f.messages.at(-1).message.content, /^\/repl input answered a READ in pi-repl-lfortran:[\s\S]*Output:\ngot 7\n```$/);
	assert.deepEqual(f.shown(f.messages.at(-1).message), ["/repl input · pi-repl-lfortran  completed", "7", "got 7"]);
	const posted = f.messages.length;
	assert.match((await f.repl("input 8"))[0].message, /^No READ from pi-repl is waiting in the LFortran session, so nothing was sent\.$/);
	assert.equal(f.messages.length, posted);
	await f.repl("send lfortran\nfail");
	assert.equal(f.shown(f.messages.at(-1).message)[0], "/repl send · pi-repl-lfortran  completed, with an error");
});

test("repl_start, repl_send, a READ answered with repl_input and /repl input, repl_status, and /repl stop", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	const started = await f.start();
	assert.equal(started.details.ready, true, text(started));
	assert.match(text(started), /Started the shared LFortran session: pi-repl-lfortran[\s\S]*LFortran version: 0\.0\.0-fake[\s\S]*Readiness: the helper and kernel are ready/);
	assert.match(text(await f.start()), /already running; reused/);

	const hello = await f.send("print:hello");
	assert.match(text(hello), /^Completed\.\nExecution: [0-9a-f]{32}\n\nSubmitted code:\nprint:hello\n\nOutput:\nhello$/);
	assert.equal(hello.details.state, "completed");
	assert.match(text(await f.send("fail")), /^Completed, with an error[\s\S]*it failed/);

	const reading = await f.send("read");
	assert.match(text(reading), /Waiting for input: the cell's READ asks "\? "[\s\S]*repl_input token='[0-9a-f]{32}'/);
	assert.equal(reading.details.state, "waiting-input");
	const answered = await f.input(TOKEN.exec(text(reading))[1], "42\n");
	assert.match(text(answered), /^Completed\.[\s\S]*Output:\ngot 42$/);
	await assert.rejects(f.input(TOKEN.exec(text(reading))[1], "43"), /doesn't answer a READ that is waiting/);

	// /repl input passes the text on exactly, its leading spaces too, and posts the result to the conversation.
	const again = await f.send("read");
	assert.deepEqual(await f.repl(`input ${TOKEN.exec(text(again))[1]}   spaced`), []);
	assert.match(f.messages.at(-1).message.content, /^\/repl input answered a READ in pi-repl-lfortran:\n\n```\nCompleted\.[\s\S]*Output:\ngot   spaced\n```$/);

	// A cell that outlasts the wait goes on, and can be looked up exactly; meanwhile, another is refused.
	const slow = await f.send("sleep:1500", { timeoutMs: 1000 });
	assert.match(text(slow), /^Still running after 1 s\. It goes on[\s\S]*Look it up with repl_status target='lfortran' execution='[0-9a-f]{32}'/);
	await assert.rejects(f.send("print:x"), /Another LFortran cell is still unresolved[\s\S]*execution='[0-9a-f]{32}'/);
	await until(async () => /^Completed\./.test(text(await f.status({ target: "lfortran", execution: slow.details.executionId }))), { what: "the slow cell to finish" });
	assert.match(text(await f.status({ execution: slow.details.submissionId })), /^Completed\./, "a submission ID finds it too");
	await assert.rejects(f.status({ target: "lfortran", execution: "pi-never-sent-1234" }), /No cell with that ID reached this LFortran session/);
	await assert.rejects(f.status({ target: "python", execution: slow.details.executionId }), /for LFortran and Lean cells/);
	const status = text(await f.status({ target: "lfortran" }));
	assert.match(status, /The person's prompt: at LFortran's prompt[\s\S]*The helper and kernel: ready/);
	assert.match(text(await f.status()), /Shared LFortran session: pi-repl-lfortran/);

	// Cancelled before it starts: nothing is sent, and no READ is answered.
	const before = (await f.status({ target: "lfortran" })).details.lfortran.current.executionId;
	await assert.rejects(f.send("print:never", { }, AbortSignal.abort()), /Cancelled before anything was sent/);
	assert.equal((await f.status({ target: "lfortran" })).details.lfortran.current.executionId, before);
	const waiting = await f.send("read");
	await assert.rejects(f.input(TOKEN.exec(text(waiting))[1], "1", {}, AbortSignal.abort()), /Cancelled before anything was sent[\s\S]*the READ still waits/);
	// A wait leaves no listeners on the signal it was given.
	const controller = new AbortController();
	assert.match(text(await f.input(TOKEN.exec(text(waiting))[1], "5", {}, controller.signal)), /got 5/);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	await f.send("sleep:300", {}, controller.signal);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);

	// Every status is bounded, the overview too.
	await f.send("big:300000");
	const overview = text(await f.status());
	assert.ok(Buffer.byteLength(overview) <= DEFAULT_MAX_BYTES, `${Buffer.byteLength(overview)} bytes`);
	assert.match(overview, /REPL response truncated/);

	const [stopped] = await f.repl("stop lfortran");
	assert.equal(stopped.level, "info", stopped.message);
	assert.match(stopped.message, /Stopped the shared LFortran session/);
	await assert.rejects(f.send("print:x"), /No shared LFortran session is running/);
});

test("the session's clean record: an entry for each cell, as the other runtimes' sends are recorded, and /repl export lfortran", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	// The person's name for their sends, rather than whatever this account has saved.
	const previousName = process.env.PI_REPL_USER_NAME;
	process.env.PI_REPL_USER_NAME = "Ada";
	defer(t, () => { if (previousName === undefined) delete process.env.PI_REPL_USER_NAME; else process.env.PI_REPL_USER_NAME = previousName; });
	assert.equal((await f.start()).details.ready, true);
	const { recordId, recordPath } = (await f.status({ target: "lfortran" })).details.lfortran;
	assert.match(recordId, /^[0-9a-f]{32}$/);
	const entries = () => JSON.parse(readFileSync(recordPath, "utf8")).entries;
	await f.send("print:hello");
	await f.send("fail");
	// A READ that waits: its entry is pending until the cell settles.
	const reading = await f.send("read");
	await until(() => entries().at(-1)?.code === "read", { what: "the READ's entry" });
	assert.equal(entries().at(-1).status, "sent");
	await f.input(TOKEN.exec(text(reading))[1], "21");
	assert.deepEqual(await f.repl("send lfortran\nprint:from the person"), []);
	await until(() => entries().length === 4 && entries().every((entry) => entry.status !== "sent"), { what: "four settled entries" });
	const [hello, failed, read, person] = entries();
	assert.match(hello.id, /^pi-repl:tool:[0-9a-f-]{36}$/);
	assert.deepEqual([hello.origin, hello.mode, hello.label, hello.runtime, hello.sessionName, hello.status, hello.code, hello.output], ["pi-repl", "agent", "Pi", "lfortran", "pi-repl-lfortran", "captured", "print:hello", "hello"]);
	// What it printed, the kernel's error among it, and then what the status alone would lose.
	assert.deepEqual([failed.status, failed.output], ["captured", "it failed\n[The cell failed: Error.]"]);
	assert.deepEqual([read.status, read.output], ["captured", "got 21"]);
	assert.match(person.id, /^pi-repl:pi:send:[0-9a-f-]{36}$/);
	assert.equal(person.requestId, person.id.slice("pi-repl:".length));
	// A nested tool call's ID, which an entry ID can't hold, gets a key of its own; its request ID stays as it was.
	await f.tools.get("repl_send").execute("call_parent/1", { code: "print:nested", target: "lfortran" }, undefined, undefined, f.ctx);
	await until(() => entries().length === 5 && entries()[4].status === "captured", { what: "the nested call's entry" });
	assert.match(entries()[4].id, /^pi-repl:hashed:tool:call_parent_1\.[0-9a-f]{20}$/);
	assert.deepEqual([entries()[4].requestId, entries()[4].output], ["tool:call_parent/1", "nested"]);
	assert.deepEqual([person.mode, person.label, person.output], ["raw", "Ada", "from the person"]);
	// A host that prints the result, as agent-repl's `send lfortran` does, gives its own request ID and label.
	const hosted = await f.module.sendLfortranForHost(f.pi, f.ctx, { code: "print:from the terminal", requestId: "cli:send:00000000-0000-4000-8000-000000000001", label: "Ada" });
	assert.match(hosted.text, /^\/repl send to pi-repl-lfortran:\n\n```\nCompleted\.[\s\S]*Output:\nfrom the terminal\n```$/);
	await until(() => entries().length === 6 && entries()[5].status === "captured", { what: "the host's entry" });
	assert.deepEqual([entries()[5].id, entries()[5].label, entries()[5].mode], ["pi-repl:cli:send:00000000-0000-4000-8000-000000000001", "Ada", "raw"]);
	assert.match(text(await f.status({ target: "lfortran" })), new RegExp(`- Clean shared record: ${recordPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(6 entries\\)\\.`));
	const [exported] = await f.repl("export lfortran");
	const path = /^Exported 6 clean record entries to (.+\.md)$/.exec(exported.message)?.[1];
	assert.ok(path, exported.message);
	assert.match(readFileSync(path, "utf8"), /print:hello[\s\S]*from the person/);
	assert.equal(exported.level, "info");

	// A record.json that doesn't belong to this session, as a reused directory might hold, is never used.
	const file = join((await readSessionIdentity(f.tmux, "pi-repl-lfortran")).dir, "record.json");
	const original = readFileSync(file, "utf8");
	for (const change of [{ identity: { ...JSON.parse(original).identity, tmuxSessionId: "$99" } }, { owner: "0".repeat(32) }, { recordId: "f".repeat(32) }]) {
		writeFileSync(file, JSON.stringify({ ...JSON.parse(original), ...change }));
		assert.match(text(await f.status({ target: "lfortran" })), /- Clean shared record: none; this session's cells aren't recorded\./, JSON.stringify(change));
		assert.match((await f.repl("export lfortran"))[0].message, /^pi-repl-lfortran has no clean record to export/);
	}
	writeFileSync(file, original);
});

test("PI_REPL_LFORTRAN names an lfortran that isn't on PATH, and the command to rejoin uses its path", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	// The fixture's lfortran, moved off PATH to a folder whose name needs quoting.
	const binary = join(f.base, "lfortran build", "lfortran");
	mkdirSync(dirname(binary));
	renameSync(f.lfortran, binary);
	process.env.PI_REPL_LFORTRAN = binary;
	defer(t, () => { delete process.env.PI_REPL_LFORTRAN; });
	const started = await f.start();
	assert.equal(started.details.ready, true, text(started));
	assert.ok(text(started).includes(`(${realpathSync(binary)}, from PI_REPL_LFORTRAN).`), text(started));
	assert.match(text(await f.send("print:hello")), /Output:\nhello$/);
	await f.tmux(["send-keys", "-t", (await f.windows())[0][2], "C-d"]);
	await until(async () => (await f.windows())[0][4] === "1", { what: "the person's pane to end" });
	const status = text(await f.status({ target: "lfortran" }));
	assert.ok(status.includes(`They can rejoin with: '${realpathSync(binary)}' --connect `), status);
});

test("a start that finds another start's session reports no lfortran of its own", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	assert.equal((await f.start()).details.created, true);
	// This start looked before the other made the session, so it found lfortran itself, and then reused the other's session.
	let hidden = true;
	const tmux = async (args) => {
		if (hidden && args[0] === "list-sessions") {
			hidden = false;
			return { code: 0, stdout: "", stderr: "" };
		}
		return f.tmux(args);
	};
	const result = await startLfortranRuntime({ tmux, cwd: f.base, shell: "/bin/sh", run: f.run, timeoutMs: 30_000 });
	assert.equal(hidden, false);
	assert.equal(result.details.created, false, result.text);
	assert.doesNotMatch(result.text, /^LFortran: /m);
	assert.equal(result.details.lfortran, undefined);
	assert.equal(result.details.version, undefined);
});

test("a cell that ends the kernel: its outcome is unconfirmed, the session says it's over, and it still stops", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	assert.equal((await f.start()).details.ready, true);
	const ended = await f.send("exit:3");
	assert.match(text(ended), /^Outcome unconfirmed: the kernel exited \(status 3\) before the cell's result was confirmed\. It had started[\s\S]*The kernel has ended, so the session is over for everyone[\s\S]*Output:\ndying$/);
	await assert.rejects(f.send("print:x"), /isn't taking cells: its kernel has exited/);
	assert.match(text(await f.status({ target: "lfortran" })), /The kernel has exited \(status 3\): the session is over for everyone/);
	const [stopped] = await f.repl("stop lfortran");
	assert.match(stopped.message, /Stopped the shared LFortran session/);
});

test("an outcome says only what's known: the kernel's exit, a lost connection, an invalid reply, a failed wait, and the spool", () => {
	const base = { executionId: "e".repeat(32), output: { text: "partial\n" } };
	const lost = formatExecution({ ...base, state: "unconfirmed", outcome: { kind: "connection-lost", reason: "the connection to the kernel was lost (shell)", exit: null, started: false } });
	assert.match(lost, /no evidence it started[\s\S]*may have run/);
	assert.match(lost, /Whether the kernel and the person's prompt are still running isn't known/);
	assert.doesNotMatch(lost, /over for everyone|hadn't started/);
	const exited = formatExecution({ ...base, state: "unconfirmed", outcome: { kind: "connection-lost", reason: "the connection to the kernel was lost (shell)", exit: { code: 1, signal: null }, started: true } });
	assert.match(exited, /the kernel exited \(status 1\)[\s\S]*over for everyone/);
	const invalid = formatExecution({ ...base, state: "unconfirmed", outcome: { kind: "invalid-reply", reason: "the kernel's execute_reply had no valid status (maybe)", exit: null, started: true } });
	assert.match(invalid, /whether it succeeded isn't known[\s\S]*may still be usable/);
	assert.doesNotMatch(invalid, /over for everyone/);
	const failedWait = formatExecution({ ...base, state: "running", waitFailed: "The connection to the helper closed." }, { timeoutMs: 20_000 });
	assert.match(failedWait, /The cell was taken \(it is running\), but waiting for it failed[\s\S]*isn't resent[\s\S]*execution='e{32}'/);
	const spool = (fields) => formatExecution({ ...base, state: "completed", status: "ok", output: { text: "x", truncated: true, spool: { path: "/d/out.txt", ...fields } } });
	assert.match(spool({ state: "writing" }), /still being written to \/d\/out\.txt/);
	assert.match(spool({ state: "complete", full: true }), /The full received output is in \/d\/out\.txt/);
	assert.match(spool({ state: "complete", full: false, capped: true }), /Part of the rest is in \/d\/out\.txt; the file reached its size limit/);
	assert.match(spool({ state: "failed", error: "ENOSPC" }), /writing the rest to a file failed \(ENOSPC\)/);
});

test("recovery messages say only what's known: an expired cell's last state, and an answer whose delivery is unknown", async (t) => {
	const dir = mkdtempSync("/tmp/pi-rj-fh-");
	defer(t, () => rmSync(dir, { recursive: true, force: true }));
	const owner = "b".repeat(32);
	// A helper that answers hello, says a cell is no longer kept, and drops the connection mid-answer.
	const server = net.createServer((socket) => {
		let buffered = "";
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			buffered += chunk;
			let newline;
			while ((newline = buffered.indexOf("\n")) >= 0) {
				const request = JSON.parse(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
				if (request.op === "hello") socket.write(JSON.stringify({ id: request.id, ok: true, result: { protocol: 1, launchId: owner, lifetimeId: "c".repeat(32), state: "ready" } }) + "\n");
				else if (request.op === "lookup") socket.write(JSON.stringify({ id: request.id, ok: false, error: { code: "expired", message: "gone", executionId: "e".repeat(32), state: "not-sent", status: null } }) + "\n");
				else socket.destroy();
			}
		});
	});
	await new Promise((resolve) => server.listen(join(dir, "h.sock"), resolve));
	defer(t, () => new Promise((resolve) => server.close(resolve)));
	const tmux = async (args) => args[0] === "list-sessions"
		? { code: 0, stdout: ["pi-repl-lfortran", "$1", "1800000000", "lfortran", "jupyter-helper", owner, dir, "", "%1", "%2"].join("\t") + "\n", stderr: "" }
		: { code: 1, stdout: "", stderr: "not in this test" };
	await assert.rejects(lfortranStatus({ tmux, execution: "e".repeat(32) }), (error) => /no longer keeps that cell's output; its last state was not-sent/.test(error.message) && !/\bran\b/.test(error.message));
	await assert.rejects(answerLfortranInput({ tmux, token: "d".repeat(32), text: "1" }), (error) => /whether the answer arrived isn't known[\s\S]*if the READ still waits with this token, the answer didn't arrive\. If it doesn't, that alone doesn't show the answer arrived/.test(error.message) && !/can't be used again|if not, it did/.test(error.message));
});

test("with LFortran: repl_start, repl_send, and a READ through repl_input", { skip: !REAL_LFORTRAN && "set PI_REPL_LFORTRAN" }, async (t) => {
	const f = await piFixture(t, { real: true });
	if (!f) return;
	const started = await f.start({ timeoutMs: 60_000 });
	assert.equal(started.details.ready, true, text(started));
	assert.match(text(await f.send("integer :: k = 6\nprint *, k * 7")), /^Completed\.[\s\S]*Output:\n\s*42\s*$/);
	const reading = await f.send("integer :: n\nread *, n\nprint *, n + 1");
	assert.match(text(reading), /Waiting for input/);
	assert.match(text(await f.input(TOKEN.exec(text(reading))[1], "9")), /Output:\n\s*10\s*$/);
	assert.match(text(await f.send("print *, no_such_variable")), /^Completed, with an error[\s\S]*'no_such_variable' is not declared/);
	// LFortran's cells are in the session's clean record, a failed one's error once and in plain text.
	const { recordPath } = (await f.status({ target: "lfortran" })).details.lfortran;
	const entries = () => JSON.parse(readFileSync(recordPath, "utf8")).entries;
	await until(() => entries().length === 3 && entries().every((entry) => entry.status === "captured"), { what: "three captured entries" });
	assert.match(entries()[0].output, /^\s*42\s*$/);
	assert.match(entries()[2].output, /'no_such_variable' is not declared[\s\S]*\n\[The cell failed: CompilerError\.\]$/);
	assert.equal(entries()[2].output.match(/is not declared/g).length, 1);
	assert.doesNotMatch(entries()[2].output, /\x1b/);
	// A cell run at the person's own prompt is recorded too, under the person's name.
	const [person] = await f.windows();
	for (const key of "print *, 6 * 7") {
		await f.tmux(["send-keys", "-t", person[2], "-l", key]);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	await f.tmux(["send-keys", "-t", person[2], "Enter"]);
	await until(() => entries().some((entry) => entry.code === "print *, 6 * 7" && entry.status === "captured"), { what: "the prompt's cell, settled", timeoutMs: 30_000 });
	const typed = entries().find((entry) => entry.code === "print *, 6 * 7");
	assert.match(typed.requestId, /^lfortran:prompt:[0-9a-f]{32}$/);
	assert.deepEqual([typed.mode, typed.output.trim()], ["raw", "42"]);
	const [stopped] = await f.repl("stop lfortran");
	assert.match(stopped.message, /Stopped the shared LFortran session/);
});

test("the agent is told of other clients' LFortran cells, the helper's later settled write as an update, and the cells run at the prompt, but not of its own cells", async (t) => {
	const f = await piFixture(t);
	if (!f) return;
	assert.equal((await f.start()).details.ready, true);
	const { recordPath } = (await f.status({ target: "lfortran" })).details.lfortran;
	const entries = () => JSON.parse(readFileSync(recordPath, "utf8")).entries;
	const runStart = async () => (await f.fire("before_agent_start", { prompt: "next" })).find((result) => result?.message?.customType === "pi-repl-record-activity")?.message;
	// The agent's own cell is known by its result, whenever the helper's entry for it lands.
	const mine = text(await f.send("print:mine"));
	assert.match(mine, /^Completed\.\nExecution: [0-9a-f]{32}\n/, "nothing else to tell yet");
	await f.given(mine);
	await until(() => entries().some((entry) => entry.code === "print:mine" && entry.status === "captured"), { what: "the agent's entry" });
	assert.equal(await runStart(), undefined, "its own cell isn't told back");
	// Another client's cell that waits on a READ is told as sent...
	const requestId = `cli:send:${randomUUID()}`;
	const waiting = await sendLfortranCode({ tmux: f.tmux, code: "read", requestId, label: "Ada", mode: "raw", timeoutMs: 5_000 });
	assert.equal(waiting.details.state, "waiting-input");
	await until(() => entries().some((entry) => entry.requestId === requestId), { what: "the other client's entry" });
	const told = await runStart();
	assert.match(told?.content ?? "", new RegExp(`pi-repl-lfortran \\(LFortran\\), since this conversation was last shown it:\n\n\\[entry pi-repl:${requestId} · Ada · via terminal · sent · [^\\]]*\\]\n\`\`\`fortran\nread\n\`\`\`$`));
	await f.given(told.content);
	assert.equal(await runStart(), undefined, "once told, not again");
	// ...and, when the helper writes it settled, as an update.
	await answerLfortranInput({ tmux: f.tmux, token: waiting.details.input.token, text: "7" });
	await until(() => entries().some((entry) => entry.requestId === requestId && entry.status === "captured"), { what: "the other client's settled entry" });
	const next = text(await f.send("print:after"));
	assert.match(next, new RegExp(`\\[updated · entry pi-repl:${requestId} · Ada · via terminal · captured · [^\\]]*\\]\n\`\`\`fortran\nread\n\`\`\`\n\`\`\`text\ngot 7\n\`\`\``));
	assert.match(next, /\n\nCompleted\.\nExecution: [0-9a-f]{32}\n\nSubmitted code:\nprint:after\n/);
	await f.given(next);
	// A cell of its own that waits on a READ, answered with repl_input: the answer's result shows how it ended.
	const reading = text(await f.send("read"));
	await f.given(reading);
	const answered = text(await f.input(TOKEN.exec(reading)[1], "5"));
	assert.match(answered, /^Completed\.[\s\S]*got 5/);
	await f.given(answered);
	await until(() => entries().filter((entry) => entry.code === "read").every((entry) => entry.status === "captured"), { what: "the agent's READ entry" });
	assert.equal(await runStart(), undefined, "its own READ isn't told back either");
	// Each result of a cell is known by its own text: if only the earlier one is given to the model,
	// the cell's end, which the later one showed, is told (Astra's D5 review, 2).
	const readingAgain = text(await f.send("read"));
	await f.given(readingAgain);
	const answeredAgain = text(await f.input(TOKEN.exec(readingAgain)[1], "6"));
	assert.match(answeredAgain, /got 6/);
	await f.given(readingAgain);
	await until(() => entries().filter((entry) => entry.code === "read").every((entry) => entry.status === "captured"), { what: "the second READ's entry" });
	const toldEnd = await runStart();
	assert.match(toldEnd?.content ?? "", /\[updated · entry pi-repl:tool:[^\]]* · Pi · captured · [^\]]*\]\n```fortran\nread\n```\n```text\ngot 6\n```/);
	await f.given(toldEnd.content);
	// A cell run at LFortran's own prompt is recorded by the helper, from the kernel's broadcast, under the person's name, and told once.
	const [person] = await f.windows();
	await f.tmux(["send-keys", "-t", person[2], "-l", "print:typed at the prompt"]);
	await f.tmux(["send-keys", "-t", person[2], "Enter"]);
	await until(() => entries().some((entry) => entry.code === "print:typed at the prompt" && entry.status === "captured"), { what: "the prompt's cell, settled" });
	const typed = entries().find((entry) => entry.code === "print:typed at the prompt");
	assert.match(typed.requestId, /^lfortran:prompt:[0-9a-f]{32}$/);
	assert.deepEqual([typed.origin, typed.mode, typed.output.trim()], ["pi-repl", "raw", "typed at the prompt"]);
	const toldTyped = await runStart();
	assert.match(toldTyped?.content ?? "", /\[entry pi-repl:lfortran:prompt:[0-9a-f]{32} · [^·\]]+ · via LFortran prompt · captured · [^\]]*\]\n```fortran\nprint:typed at the prompt\n```\n```text\ntyped at the prompt\n```$/);
	await f.given(toldTyped.content);
	assert.equal(await runStart(), undefined, "once told, not again");
	assert.doesNotMatch(text(await f.send("print:last")), /typed at the prompt/);
	// repl_history finds every cell recorded.
	const history = text(await f.tool("repl_history", { runtime: "lfortran" }));
	assert.match(history, new RegExp(`- pi-repl:${requestId} · Ada · via terminal · captured`));
	assert.match(history, /- pi-repl:lfortran:prompt:[0-9a-f]{32} · [^·\n]+ · via LFortran prompt · captured/);
	assert.match(text(await f.tool("repl_history", { runtime: "lfortran", entryId: `pi-repl:${requestId}` })), /```text\ngot 7\n```/);
});
