// A stand-in for leanprover-community/repl, for the Lean helper's tests: JSON requests and replies, each
// ended by a blank line, and the real REPL's behaviours the helper must cope with, as checked against
// `v4.37.0-rc1` (context/lean-runtime/proposal-lean-runtime.md):
//   - an import of a module that doesn't exist gives an environment with nothing in it, and no error;
//   - a declaration that fails still enters the environment it returns, so its name is taken;
//   - an unknown environment gives {"message": "Unknown environment."};
//   - JSON it can't parse makes it exit.
// Each line of a command is a command of its own, unless indented. Commands:
//   import M          (header) M "Missing…" fails silently
//   def|theorem X …   declares X; already declared → error; "FAIL" on the line → an error, X still declared
//   #check X          X : Type if X is known (Nat, or declared), else an error
//   #eval 2 + 2       4; #eval <anything else> echoes it
//   … sorry …         a warning and a goal with a proof state
//   #big N            an info message of N characters
//   #unicode          an info message with ℕ ⊢ ≤ and 𝔽
//   #garbage          a reply that isn't JSON
//   #exit             the REPL exits with code 3, mid-reply
//   #sleep MS         the reply comes after MS milliseconds
//   #stray            an extra reply after this one, that nothing asked for
//   #idle-garbage MS  this reply, then MS milliseconds later, with nothing asked, output that isn't JSON
//   #null             a reply that's JSON `null`, not an object
//   #reply JSON       JSON as the reply, as it is
import { StringDecoder } from "node:string_decoder";

const envs = [];
let proofStates = 0;
const decoder = new StringDecoder("utf8");
let buffer = "";

function reply(value) {
	process.stdout.write(`${JSON.stringify(value, null, 1)}\n\n`);
}

function handle(request) {
	const base = request.env === undefined ? null : envs[request.env];
	if (request.env !== undefined && !base) return reply({ message: "Unknown environment." });
	const lines = String(request.cmd ?? "").split("\n");
	if (request.env === undefined) {
		const imports = lines.filter((line) => line.startsWith("import ")).map((line) => line.slice(7).trim());
		const ok = !imports.some((name) => name.startsWith("Missing"));
		envs.push({ prelude: ok, decls: new Set(), imports });
		return reply({ env: envs.length - 1 });
	}
	const env = { prelude: base.prelude, decls: new Set(base.decls), imports: base.imports };
	const messages = [];
	const sorries = [];
	let sleep = 0;
	let stray = false;
	let idleGarbage = 0;
	let verbatim = "";
	lines.forEach((line, index) => {
		const pos = { line: index + 1, column: 0 };
		const endPos = { line: index + 1, column: line.length };
		const message = (severity, data, column = 0) => messages.push({ severity, pos: { line: index + 1, column }, endPos, data });
		const declared = /^(?:def|theorem|lemma|abbrev)\s+([^\s:(]+)/.exec(line);
		if (declared) {
			const name = declared[1];
			if (env.decls.has(name)) return message("error", `\`${name}\` has already been declared`, line.indexOf(name));
			env.decls.add(name);
			if (line.includes("FAIL")) return message("error", "unsolved goals\n⊢ False", line.indexOf(":="));
		}
		if (/\bsorry\b/.test(line)) {
			message("warning", "declaration uses `sorry`");
			sorries.push({ proofState: proofStates++, pos, endPos, goal: "a b : ℕ\nh : a ≤ b\n⊢ a + 1 ≤ b + 1" });
		}
		let match;
		if ((match = /^#check\s+(\S+)/.exec(line))) {
			const name = match[1];
			if (env.prelude && (name === "Nat" || env.decls.has(name))) message("info", `${name} : Type`);
			else message("error", `Unknown identifier \`${name}\``, 7);
		} else if ((match = /^#eval\s+(.*)$/.exec(line))) {
			message("info", match[1].trim() === "2 + 2" ? "4" : match[1].trim());
		} else if ((match = /^#big\s+(\d+)/.exec(line))) {
			message("info", "x".repeat(Number(match[1])));
		} else if (line.startsWith("#unicode")) {
			message("info", "ℕ ⊢ ≤ 𝔽");
		} else if (line.startsWith("#garbage")) {
			sleep = -1;
		} else if (line.startsWith("#exit")) {
			sleep = -2;
		} else if ((match = /^#sleep\s+(\d+)/.exec(line))) {
			sleep = Number(match[1]);
		} else if (line.startsWith("#stray")) {
			stray = true;
		} else if ((match = /^#idle-garbage\s+(\d+)/.exec(line))) {
			idleGarbage = Number(match[1]);
		} else if (line.startsWith("#null")) {
			sleep = -3;
		} else if (line.startsWith("#reply ")) {
			sleep = -4;
			verbatim = line.slice(7);
		}
	});
	if (sleep === -1) {
		process.stdout.write("this is not JSON\n\n");
		return undefined;
	}
	if (sleep === -2) {
		process.stdout.write('{"messages": [');
		process.exit(3);
	}
	if (sleep === -3) {
		process.stdout.write("null\n\n");
		return undefined;
	}
	if (sleep === -4) {
		process.stdout.write(`${verbatim}\n\n`);
		return undefined;
	}
	envs.push(env);
	const value = { ...(messages.length ? { messages } : {}), ...(sorries.length ? { sorries } : {}), env: envs.length - 1 };
	const send = () => {
		reply(value);
		if (stray) reply({ env: 0 });
		if (idleGarbage) setTimeout(() => process.stdout.write("not JSON, and nothing asked\n\n"), idleGarbage);
	};
	if (sleep > 0) setTimeout(send, sleep);
	else send();
	return undefined;
}

process.stdin.on("data", (chunk) => {
	buffer += decoder.write(chunk);
	for (;;) {
		const end = buffer.indexOf("\n\n");
		if (end < 0) return;
		const frame = buffer.slice(0, end).trim();
		buffer = buffer.slice(end + 2);
		if (!frame) continue;
		let request;
		try {
			request = JSON.parse(frame);
		} catch {
			process.stderr.write(`uncaught exception: {"message": "Could not parse JSON"}\n`);
			process.exit(1);
		}
		handle(request);
	}
});
process.stdin.on("end", () => process.exit(0));
