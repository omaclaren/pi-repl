// What the Lean session tests share: an isolated tmux server, home and PATH with a fake `lake` on it, whose
// `lake env` puts a fake `repl` (helpers/fake-lean-repl.js) on PATH, and Lean projects to start sessions in.
// Every fake process records itself in the harness's ledger first, so that one left behind is cleaned up.
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defer } from "./repl-test-lfortran.js";
import { createTestTmux } from "./repl-test-tmux.js";

export const FAKE_LEAN_REPL = fileURLToPath(new URL("./fake-lean-repl.js", import.meta.url));
export const TOOLCHAIN = "leanprover/lean4:v4.37.0-rc1";

// Every Lean start sets up a shared record under the temporary directory: these tests' go to a private one.
const temporary = mkdtempSync(join(tmpdir(), "pi-repl-lean-tests-"));
process.env.TMPDIR = temporary;
process.env.XDG_CONFIG_HOME = join(temporary, "config");
delete process.env.PI_REPL_USER_NAME;
process.on("exit", () => rmSync(temporary, { recursive: true, force: true }));
// pi-repl reads these; the tests set them only where they mean to.
for (const name of ["PI_REPL_LEAN_REPL", "PI_REPL_LEAN_IMPORTS"]) delete process.env[name];
export const tmuxAvailable = process.platform !== "win32" && spawnSync("tmux", ["-V"]).status === 0;
const quote = (text) => `'${text.replace(/'/g, `'"'"'`)}'`;

/** A Lean project: a lakefile and lean-toolchain, and a manifest that requires Mathlib directly if asked. */
export function leanProject(dir, { mathlib = false, toolchain = TOOLCHAIN } = {}) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "lakefile.toml"), 'name = "demo"\n');
	writeFileSync(join(dir, "lean-toolchain"), `${toolchain}\n`);
	writeFileSync(join(dir, "lake-manifest.json"), JSON.stringify({ version: "1.1.0", name: "demo", packages: mathlib ? [{ name: "mathlib", inherited: false }, { name: "batteries", inherited: true }] : [] }));
	return dir;
}

/**
 * An isolated tmux server, home and PATH with a fake `lake`, and two Lean projects (`project`, `other`).
 * The fake lake's `env` runs its command with LEAN_PATH set and the fake repl on PATH; its `env lean
 * --stdin` says a module is missing, as Lean would for a header that doesn't load.
 */
export function leanFixture(t, { env: extra = {} } = {}) {
	if (!tmuxAvailable) { t.skip("tmux is required"); return null; }
	// By its real path (/tmp is a link on macOS), as the session names its project.
	const base = realpathSync(mkdtempSync("/tmp/pi-rl-st-"));
	defer(t, () => rmSync(base, { recursive: true, force: true }));
	const [home, bin, replBin, root] = ["home", "bin", "repl-bin", "root"].map((name) => join(base, name));
	for (const dir of [home, bin, replBin, root]) mkdirSync(dir);
	writeFileSync(join(home, ".profile"), `export PATH=${quote(`${bin}:${process.env.PATH}`)}\n`);
	const config = join(base, "tmux.conf");
	writeFileSync(config, "set -g base-index 0\nset -g pane-base-index 0\nset -g default-shell /bin/sh\n");
	const env = { ...process.env, HOME: home, SHELL: "/bin/sh", PATH: `${bin}:${process.env.PATH}`, ...extra };
	delete env.TMUX;
	delete env.TMUX_PANE;
	const harness = createTestTmux(t, { cwd: base, env, config });
	defer(t, () => harness.cleanup());
	writeFileSync(join(replBin, "repl"), `#!/bin/sh\n${harness.launcherPrologue}exec ${quote(process.execPath)} ${quote(FAKE_LEAN_REPL)} "$@"\n`, { mode: 0o700 });
	writeFileSync(join(bin, "lake"), [
		"#!/bin/sh",
		harness.launcherPrologue.trimEnd(),
		'if [ "$1" = env ]; then',
		// What would make Lake use another Lean, or elan another toolchain, never reaches it.
		'  if [ -n "${LAKE_OVERRIDE_LEAN:-}${ELAN_TOOLCHAIN:-}" ]; then echo "fake lake: run with LAKE_OVERRIDE_LEAN or ELAN_TOOLCHAIN set" >&2; exit 1; fi',
		"  shift",
		'  if [ "$1" = lean ] && [ "$2" = --stdin ]; then cat >/dev/null; echo "<stdin>:2:0: error: unknown module prefix \'MissingModule\'"; exit 1; fi',
		`  LEAN_PATH=/fake/lib; PATH=${quote(replBin)}:$PATH; export LEAN_PATH PATH`,
		'  exec "$@"',
		"fi",
		'echo "fake lake: $*" >&2; exit 1',
		"",
	].join("\n"), { mode: 0o700 });
	const project = leanProject(join(base, "project"));
	const other = leanProject(join(base, "other"));
	const tmux = async (args) => {
		try {
			const result = await harness.run(args);
			return { code: 0, stdout: result.stdout, stderr: result.stderr };
		} catch (error) {
			return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message };
		}
	};
	// As pi-repl's own runners do, an environment given is the one the command runs with.
	const run = (file, args, { timeoutMs = 15_000, cwd = base, env: given } = {}) => new Promise((resolve) => execFile(file, args, { env: given ?? env, cwd, timeout: timeoutMs }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr })));
	return {
		base, root, env, tmux, harness, run, project, other, lake: join(bin, "lake"), repl: join(replBin, "repl"), replBin,
		windows: async () => (await tmux(["list-windows", "-t", "=pi-repl-lean", "-F", "#{window_index}\t#{pane_id}\t#{remain-on-exit}\t#{pane_dead}"])).stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t")),
		pane: async (paneId) => (await tmux(["capture-pane", "-p", "-t", paneId])).stdout,
	};
}
