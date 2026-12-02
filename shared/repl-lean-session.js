// The tmux side of pi-repl's shared Lean session (design: context/lean-runtime/proposal-lean-runtime.md):
// finding the Lean project, `lake` and the REPL, starting the session with the helper (repl-lean-helper.js)
// in its one window, reading its identity back, and its verified stop. Callers pass `tmux(args)`, which
// resolves with { code, stdout, stderr }, as for repl-jupyter-session.js, whose session directory, identity
// reading and verified stop it shares, through a session kind of its own.
//
//   window 1, the helper's:  node repl-lean-helper.js --dir DIR --project ROOT --repl PATH --lake PATH [--import M]...
//                            └─ repl, in ROOT, with `lake env`'s environment

import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HelperClient } from "./repl-jupyter-helper.js";
import { LAUNCH_FILE, createSessionDir, defaultShell, readReadyMarker, readSessionIdentity, runCommand, stopVerifiedJupyterSession } from "./repl-jupyter-session.js";
import { LEAN_HELPER_FILES, LEAN_HELPER_PROTOCOL_VERSION, LEAN_OWNER_ENV, RECORD_FILE, lakeProcessEnv, validLeanModuleName } from "./repl-lean-helper.js";
import {
	REPL_SESSION_RECORD_ID_OPTION, REPL_SESSION_RECORD_ROOT_KEY_OPTION, REPL_SESSION_RECORD_VERSION, REPL_SESSION_RECORD_VERSION_OPTION,
	bindReplSessionRecordRoot, createReplSessionRecordId, ensureReplSessionRecord, getReplSessionRecordRoot, replSessionRecordRootKeyTmux,
} from "./repl-session-record.js";

export const LEAN_SESSION_NAME = "pi-repl-lean";
// Pi Studio pastes only into a session whose send path is unset or "pane".
export const LEAN_SEND_PATH = "lean-helper";
export const LEAN_OPTIONS = Object.freeze({
	runtime: "@pi_repl_runtime",
	sendPath: "@pi_repl_send_path",
	owner: "@pi_repl_lean_owner",
	dir: "@pi_repl_lean_dir",
	project: "@pi_repl_lean_project",
	repl: "@pi_repl_lean_repl",
	helperPane: "@pi_repl_lean_helper_pane",
});
/** What the shared identity reading and verified stop need to know of a Lean session. */
export const LEAN_SESSION_KIND = Object.freeze({
	runtime: "lean", label: "Lean", options: LEAN_OPTIONS, ownerEnv: LEAN_OWNER_ENV, panes: ["helperPane"], program: (identity) => identity.repl,
});
export const LEAN_HELPER_SCRIPT = fileURLToPath(new URL("./repl-lean-helper.js", import.meta.url));
export const LEAN_ATTACH = `tmux attach -r -t ${LEAN_SESSION_NAME}`;
const OWNER = /^[0-9a-f]{32}$/;
const PANE = /^%\d+$/;
const WINDOW = /^@\d+$/;
const SESSION = /^\$\d+$/;
const LOOKUP_MARKER = "pi-repl-lean-lookup";
const CONTROL = /[\x00-\x1f\x7f]/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

/**
 * The Lean project a session for `cwd` belongs to: the nearest directory at or above it with a lakefile
 * (lakefile.lean or lakefile.toml) and a lean-toolchain, by its real path; null if there's none.
 */
export function findLeanProject(cwd) {
	let dir;
	try {
		dir = realpathSync(cwd);
	} catch {
		return null;
	}
	for (;;) {
		if ((existsSync(join(dir, "lakefile.lean")) || existsSync(join(dir, "lakefile.toml"))) && existsSync(join(dir, "lean-toolchain"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

const readToolchain = (dir) => {
	try {
		return readFileSync(join(dir, "lean-toolchain"), "utf8").trim().split("\n")[0].trim();
	} catch {
		return null;
	}
};

/**
 * A toolchain as elan resolves its name, offline: the origin is `leanprover/lean4` unless given; a release
 * starting with a digit gets a `v` (`4.9.0` is `v4.9.0`); and lean4's nightlies come from
 * `leanprover/lean4-nightly`. So `4.9.0` is `leanprover/lean4:v4.9.0`.
 */
export function normalizeLeanToolchain(name) {
	const trimmed = String(name).trim();
	const colon = trimmed.indexOf(":");
	let [origin, release] = colon >= 0 ? [trimmed.slice(0, colon), trimmed.slice(colon + 1)] : trimmed.includes("/") ? [trimmed, ""] : ["leanprover/lean4", trimmed];
	if (!release) return trimmed;
	if (origin === "leanprover/lean4" && (release === "nightly" || release.startsWith("nightly-"))) origin = "leanprover/lean4-nightly";
	if (/^\d/.test(release)) release = `v${release}`;
	return `${origin}:${release}`;
}

/** The directory elan installs a toolchain in, under ELAN_HOME/toolchains: `/` becomes `--`, and `:` `---`. */
export const elanToolchainDir = (name) => name.replace(/\//g, "--").replace(/:/g, "---");

const PACKAGE_NAME = /^[\p{L}\p{N}_.'!?-]{1,128}$/u;
/**
 * A Lean name as Lake writes it: its components, split at dots outside «» (`«doc-gen4»` is one component,
 * doc-gen4; `«Model.Core»` one, Model.Core; `Model.Core` two); null if it isn't one, or has a component that
 * is a number (`Model.1`), which Lake keeps apart from the text `Model.«1»` though both name one directory.
 * Lake names a package's directory by its components joined by dots, so two packages can share one.
 */
function lakeNameParts(raw) {
	if (typeof raw !== "string" || !raw) return null;
	const parts = [];
	let current = "";
	let quoted = false;
	let anyQuoted = false;
	let numeric = false;
	const end = () => {
		if (!anyQuoted && /^\d+$/.test(current)) numeric = true;
		parts.push(current);
		current = "";
		anyQuoted = false;
	};
	for (const char of raw) {
		if (char === "«" && !quoted) quoted = anyQuoted = true;
		else if (char === "»" && quoted) quoted = false;
		else if (char === "." && !quoted) end();
		else current += char;
	}
	end();
	return quoted || numeric || parts.some((part) => !part) ? null : parts;
}
const present = (path) => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const inside = (path, dir) => path === dir || path.startsWith(`${dir}/`);

/**
 * Whether `lake` is elan's proxy, which installs a missing toolchain when it runs: a link to elan, or
 * elan itself under another name (its installer makes hard links), or one in ELAN_HOME/bin.
 */
export function isElanProxy(lake, elanHome) {
	try {
		if (["elan", "elan-init"].includes(basename(realpathSync(lake)))) return true;
		if (inside(lake, join(elanHome, "bin"))) return true;
		const [proxy, elan] = [statSync(lake), statSync(join(elanHome, "bin", "elan"))];
		return proxy.dev === elan.dev && proxy.ino === elan.ino;
	} catch {
		return false;
	}
}

/**
 * The project's toolchain as elan has it installed, for a `lake` that is elan's proxy: { name, lake }, the
 * toolchain's own lake, which runs without elan, so that nothing can install a toolchain or choose another.
 * elan's read-only `dump-state --no-net`, run in the project without ELAN_TOOLCHAIN, says which toolchain the
 * project's lean-toolchain resolves to and whether it's installed; an elan without it is matched by name.
 * Throws why the session can't use it.
 */
export async function installedLeanToolchain({ project, toolchain, lake, elanHome, run, timeoutMs }) {
	const elan = [join(dirname(lake), "elan"), join(elanHome, "bin", "elan")].find(executable);
	let state = null;
	if (elan) {
		const env = { ...process.env };
		delete env.ELAN_TOOLCHAIN;
		const dumped = await run(elan, ["dump-state", "--no-net"], { cwd: project, timeoutMs, env });
		try {
			state = dumped.code === 0 ? JSON.parse(dumped.stdout)?.toolchains : null;
		} catch {}
	}
	const notInstalled = (name) => new Error(`The project's Lean, ${toolchain}, isn't installed, and elan would download it. Install it yourself (\`elan toolchain install ${name}\`), then start again; nothing was started.`);
	let name;
	let path;
	if (state && typeof state === "object" && state.active_override && typeof state.resolved_active === "object") {
		const reason = state.active_override.reason;
		const file = reason && typeof reason === "object" ? reason.ToolchainFile : undefined;
		let fromProject = false;
		try {
			fromProject = typeof file === "string" && realpathSync(dirname(file)) === project;
		} catch {}
		if (!fromProject) throw new Error(`elan is set to choose the toolchain in ${project} another way (${JSON.stringify(reason).slice(0, 200)}), not by its lean-toolchain, so the session can't tell which Lean it would get; nothing was started.`);
		const live = state.resolved_active.live;
		if (typeof live?.Ok !== "string") throw new Error(`elan can't resolve the project's Lean, ${toolchain}, without the network (${String(live?.Err ?? "no reason given").slice(0, 200)}); pin a version in lean-toolchain, or install it yourself. Nothing was started.`);
		name = live.Ok;
		path = (Array.isArray(state.installed) ? state.installed : []).find((entry) => entry?.resolved_name === name)?.path;
		if (typeof path !== "string") throw notInstalled(name);
	} else {
		name = normalizeLeanToolchain(toolchain);
		path = join(elanHome, "toolchains", elanToolchainDir(name));
		if (!existsSync(path)) throw notInstalled(name);
	}
	const own = join(path, "bin", "lake");
	if (!executable(own)) throw new Error(`The project's Lean, ${name}, is installed at ${path}, but it has no lake; nothing was started.`);
	return { name, lake: own };
}

/** Lake's reading of a manifest's version: a number n is 0.n.0, a string a semantic version; null if neither. */
function lakeManifestVersion(value) {
	if (Number.isSafeInteger(value) && value >= 0) return [0, value, 0];
	const parsed = typeof value === "string" ? /^v?(\d+)\.(\d+)\.(\d+)/.exec(value) : null;
	return parsed ? parsed.slice(1).map(Number) : null;
}
const versionBefore = (a, b) => ((a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2])) < 0;

/**
 * A manifest's or package-overrides file's entries as Lake reads them: [{ name, rev }] with `rev` for a git
 * package and null for a path one. Before version 7 an entry is `{ git: { name, rev, … } }` or `{ path: … }`,
 * after it `{ type, name, rev, … }`. Throws for what the session can't read as Lake would.
 */
function lakePackageEntries(parsed, path) {
	const packages = parsed?.packages ?? [];
	if (!Array.isArray(packages)) throw new Error(`${path} has no list of packages the session can check; nothing was started.`);
	if (!packages.length) return [];
	const version = lakeManifestVersion(parsed.version ?? parsed.schemaVersion);
	// What a manifest holds isn't repeated in errors: a git URL in it can carry credentials.
	if (!version || version[0] > 1 || versionBefore(version, [0, 5, 0])) throw new Error(`${path} has no version (from 0.5.0 to 1.x) the session can check; nothing was started.`);
	const early = versionBefore(version, [0, 7, 0]);
	return packages.map((pkg, index) => {
		const entry = early ? (isObject(pkg?.git) ? { ...pkg.git, type: "git" } : isObject(pkg?.path) ? { ...pkg.path, type: "path" } : null) : pkg;
		// Known by its name's components, as Lake knows it; its directory is their spelling. A name the
		// session can't key as Lake does can't be told from another, so it isn't checked past.
		const parts = lakeNameParts(entry?.name);
		if (!parts && (entry?.type === "git" || entry?.type === "path")) {
			throw new Error(`${path}'s package entry ${index + 1} has a name the session can't check (a number as a component, unbalanced «», or an empty component); nothing was started.`);
		}
		const id = parts ? JSON.stringify(parts) : `entry ${index + 1} of ${path}`;
		const dir = parts ? parts.join(".") : null;
		if (entry?.type === "git") return { id, dir, rev: entry.rev };
		if (entry?.type === "path") return { id, dir, rev: null };
		// Which entry, and not what it holds: a git URL can carry credentials.
		throw new Error(`${path}'s package entry ${index + 1} isn't one the session can read (it takes ${early ? "{ git: { name, rev, … } } or { path: { … } }" : "{ type: \"git\", name, rev, … } or { type: \"path\", … }"}); nothing was started.`);
	});
}

/**
 * Checks that `lake env` can load the project's workspace without fetching anything: Lake clones a
 * dependency that's missing, fetches one that isn't at the revision lake-manifest.json names (or that the
 * workspace's package-overrides.json puts in its place), and, with no manifest, resolves and fetches the
 * lakefile's requirements. Throws why not.
 */
export async function checkLeanWorkspace(project, { run, timeoutMs }) {
	const path = join(project, "lake-manifest.json");
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error?.code !== "ENOENT") throw new Error(`${path} can't be read (${error.message}); nothing was started.`);
		// `require` in either form: Lean's `require …`, or TOML's `[[require]]` or `require = [...]`.
		const requires = ["lakefile.lean", "lakefile.toml"].some((name) => {
			try {
				return /\brequire\b/.test(readFileSync(join(project, name), "utf8"));
			} catch {
				return false;
			}
		});
		if (requires) throw new Error(`${project} has dependencies but no lake-manifest.json, so Lake would fetch them. Run \`lake update\` and \`lake build\` there first; nothing was started.`);
		return;
	}
	let manifest;
	try {
		manifest = JSON.parse(text);
	} catch {
		// Not JSON.parse's message, which quotes the file.
		throw new Error(`${path} isn't valid JSON; nothing was started.`);
	}
	// Lake keeps git packages where the manifest says; without that, where the lakefile does, which isn't read here.
	const packagesDir = typeof manifest?.packagesDir === "string" && manifest.packagesDir ? manifest.packagesDir : null;
	// Lake puts the workspace's package overrides in place of the manifest's entries of the same name.
	const entries = new Map();
	for (const entry of lakePackageEntries(manifest, path)) entries.set(entry.id, entry);
	// The workspace's own Lake directory, always .lake, whatever the manifest says.
	const overridesPath = join(project, ".lake", "package-overrides.json");
	let overrides = null;
	try {
		overrides = readFileSync(overridesPath, "utf8");
	} catch (error) {
		if (error?.code !== "ENOENT") throw new Error(`${overridesPath} can't be read (${error.message}); nothing was started.`);
	}
	if (overrides !== null) {
		let parsed;
		try {
			parsed = JSON.parse(overrides);
		} catch {}
		if (!isObject(parsed)) throw new Error(`${overridesPath} isn't a list of packages the session can check; nothing was started.`);
		for (const entry of lakePackageEntries(parsed, overridesPath)) entries.set(entry.id, entry);
	}
	const unready = [];
	if (packagesDir === null && [...entries.values()].some((pkg) => pkg.rev !== null)) {
		throw new Error(`${path} doesn't say where Lake keeps the project's packages (packagesDir), so the session can't check them; nothing was started.`);
	}
	// Two packages Lake tells apart, but whose directories are the same, can't both be checked.
	const byDir = new Map();
	for (const pkg of entries.values()) {
		if (pkg.dir === null) continue;
		if (byDir.has(pkg.dir) && byDir.get(pkg.dir) !== pkg.id) {
			throw new Error(`${path} names two packages that Lake keeps in one directory${PACKAGE_NAME.test(pkg.dir) ? ` (${pkg.dir})` : ""}, so the session can't check them; nothing was started.`);
		}
		byDir.set(pkg.dir, pkg.id);
	}
	for (const pkg of entries.values()) {
		if (pkg.rev === null) continue;
		// A name that is a package's directory name, and only such a name is repeated; any other is counted.
		const name = typeof pkg.dir === "string" && PACKAGE_NAME.test(pkg.dir) && pkg.dir !== "." && pkg.dir !== ".." ? pkg.dir : null;
		if (!name || typeof pkg.rev !== "string") {
			unready.push("an entry the session can't name");
			continue;
		}
		// As Lake joins them: an absolute packagesDir is where the packages are.
		// The directory as Lake makes it, by joining, not normalising: `..` is the file system's to resolve. Lake
		// clones a package whose directory has no .git of its own, so one inside another checkout isn't taken.
		const dir = `${isAbsolute(packagesDir) ? packagesDir : `${project}/${packagesDir}`}/${name}`;
		if (!present(`${dir}/.git`)) {
			unready.push(name);
			continue;
		}
		// Without GIT_DIR and the like, which would choose another repository than the package's own.
		const head = await run("git", ["-C", dir, "rev-parse", "HEAD"], { cwd: project, timeoutMs, env: lakeProcessEnv() });
		if (head.code !== 0 || head.stdout.trim() !== pkg.rev) unready.push(name);
	}
	if (unready.length) {
		const named = `${unready.slice(0, 6).join(", ")}${unready.length > 6 ? ` and ${unready.length - 6} more` : ""}`;
		throw new Error(`${project}'s dependencies aren't all checked out at the revisions its lake-manifest.json names (${named}), so Lake would fetch them. Fetch and build them there first (\`lake build\`; for Mathlib, \`lake exe cache get\` first); nothing was started.`);
	}
}

/**
 * The imports a new session loads: PI_REPL_LEAN_IMPORTS when it's set (empty for none), else Mathlib if
 * the project is Mathlib or requires it directly, as its lake-manifest.json says, else none.
 */
export function leanImports(project, setting = process.env.PI_REPL_LEAN_IMPORTS) {
	if (setting !== undefined) {
		const names = setting.trim() ? setting.trim().split(/\s+/) : [];
		const bad = names.find((name) => !validLeanModuleName(name));
		if (bad !== undefined) throw new Error(`PI_REPL_LEAN_IMPORTS has ${JSON.stringify(bad.slice(0, 80))}, which isn't a Lean module name; nothing was started.`);
		if (names.length > 64) throw new Error("PI_REPL_LEAN_IMPORTS names more than 64 modules; nothing was started.");
		return { imports: names, from: "PI_REPL_LEAN_IMPORTS" };
	}
	let manifest = null;
	try {
		manifest = JSON.parse(readFileSync(join(project, "lake-manifest.json"), "utf8"));
	} catch {}
	const usesMathlib = manifest?.name === "mathlib"
		|| (Array.isArray(manifest?.packages) && manifest.packages.some((pkg) => pkg?.name === "mathlib" && pkg?.inherited === false));
	return { imports: usesMathlib ? ["Mathlib"] : [], from: usesMathlib ? "the project's Mathlib dependency" : "the default (none)" };
}

/** A path found by the login shell after a marker line, so that its startup files' output is passed over. */
async function lookUp(name, { shell, cwd, run, timeoutMs }) {
	const found = await run(shell, ["-i", "-l", "-c", `echo ${LOOKUP_MARKER}; command -v ${name}`], { cwd, timeoutMs });
	const after = found.code === 0 ? new RegExp(`(?:^|\n)${LOOKUP_MARKER}\n([\\s\\S]*)$`).exec(found.stdout)?.[1] : undefined;
	const printed = after?.replace(/\n$/, "") ?? "";
	return printed.startsWith("/") ? printed : null;
}

const executable = (path) => {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

/**
 * A path the session can keep in a tmux option and pass to the helper: real, executable, without control
 * characters. With `followLast` false, its last link is kept: elan's proxies tell `lake` from `elan` by the
 * name they're run by.
 */
function usablePath(path, what, { followLast = true } = {}) {
	let real;
	try {
		real = followLast ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path));
	} catch (error) {
		throw new Error(`${what} is ${path}, but it can't be resolved: ${error.message}`);
	}
	if (CONTROL.test(real)) throw new Error(`${what}'s path, ${JSON.stringify(real)}, has a tab, line break or other control character, which the session can't keep.`);
	if (!executable(real)) throw new Error(`${what} is ${real}, but it isn't an executable file.`);
	return real;
}

const SETUP = "Build leanprover-community/repl at the tag matching the project's lean-toolchain (`git clone https://github.com/leanprover-community/repl && cd repl && git checkout <version> && lake build`) and set PI_REPL_LEAN_REPL to its .lake/build/bin/repl, or add `repl` as a Lake dependency of the project and run `lake build repl`.";

/**
 * Everything a new Lean session needs, checked before anything is created; nothing is installed, fetched or
 * built. Lake runs only once the project's toolchain is installed (elan's proxy would install it) and its
 * dependencies are checked out (Lake would fetch them).
 * Resolves with { project, toolchain, lake, repl, replFrom, imports, importsFrom }.
 */
export async function preflightLean({ cwd, shell = defaultShell(), run = runCommand, timeoutMs = 60_000, configuredRepl = process.env.PI_REPL_LEAN_REPL?.trim() || undefined, importsSetting = process.env.PI_REPL_LEAN_IMPORTS, elanHome = process.env.ELAN_HOME?.trim() || join(homedir(), ".elan") } = {}) {
	const project = findLeanProject(cwd);
	if (!project) throw new Error(`There's no Lean project at or above ${cwd}: the Lean session needs a directory with lakefile.lean or lakefile.toml and lean-toolchain. Start it from inside your project.`);
	if (CONTROL.test(project)) throw new Error(`The Lean project's path, ${JSON.stringify(project)}, has a control character, which the session can't keep.`);
	const toolchain = readToolchain(project);
	if (!toolchain) throw new Error(`${project}/lean-toolchain can't be read.`);
	const { imports, from: importsFrom } = leanImports(project, importsSetting);

	let lake = await lookUp("lake", { shell, cwd: project, run, timeoutMs: Math.min(timeoutMs, 15_000) });
	if (!lake) {
		const elan = join(elanHome, "bin", "lake");
		if (executable(elan)) lake = elan;
	}
	if (!lake) throw new Error(`lake wasn't found by your login shell (\`${shell} -i -l -c 'command -v lake'\`) or in ${join(elanHome, "bin")}. Install Lean with elan, and the project's toolchain (${toolchain}).`);
	lake = usablePath(lake, "lake", { followLast: false });
	// elan's proxy installs a missing toolchain, and an override can choose another: the session runs the
	// project's installed toolchain's own lake.
	if (isElanProxy(lake, elanHome)) lake = usablePath((await installedLeanToolchain({ project, toolchain, lake, elanHome, run, timeoutMs: Math.min(timeoutMs, 15_000) })).lake, "The toolchain's lake");
	await checkLeanWorkspace(project, { run, timeoutMs: Math.min(timeoutMs, 15_000) });

	let repl;
	let replFrom;
	if (configuredRepl) {
		if (!isAbsolute(configuredRepl)) throw new Error(`PI_REPL_LEAN_REPL must be the absolute path of a built repl binary, not ${configuredRepl}.`);
		repl = usablePath(configuredRepl, "PI_REPL_LEAN_REPL");
		replFrom = "PI_REPL_LEAN_REPL";
	} else {
		// `lake env` puts the workspace's and its packages' build directories on PATH; `lake exe repl` is never
		// used, since it builds.
		const found = await run(lake, ["env", "/bin/sh", "-c", `echo ${LOOKUP_MARKER}; command -v repl`], { cwd: project, timeoutMs, env: lakeProcessEnv() });
		const after = found.code === 0 ? new RegExp(`(?:^|\n)${LOOKUP_MARKER}\n([\\s\\S]*)$`).exec(found.stdout)?.[1]?.replace(/\n$/, "") : undefined;
		if (!after?.startsWith("/")) throw new Error(`No built repl was found for ${project}. ${SETUP}`);
		repl = usablePath(after, "The project's repl");
		replFrom = "the project's Lake environment";
	}
	// A checkout of leanprover-community/repl holds the binary at .lake/build/bin/repl, and its own
	// lean-toolchain at the top, four levels up; a REPL built for another Lean can't read the project's files.
	// One Lake built as the project's dependency, under its .lake, was built with the project's Lean, whatever
	// the dependency's own lean-toolchain says.
	const replToolchain = inside(repl, join(project, ".lake")) ? null : readToolchain(dirname(dirname(dirname(dirname(repl)))));
	if (replToolchain && normalizeLeanToolchain(replToolchain) !== normalizeLeanToolchain(toolchain)) {
		throw new Error(`The repl at ${repl} was built for ${replToolchain}, but ${project} uses ${toolchain}. Build the repl at the tag matching the project's version; nothing was started.`);
	}
	return { project, toolchain, lake, repl, replFrom, replToolchain, imports, importsFrom };
}

/** The helper's window's command: the login shell, then the helper. */
export function leanHelperCommand({ shell = defaultShell(), nodePath = process.execPath, helperScript = LEAN_HELPER_SCRIPT, dir, project, repl, lake, imports }) {
	// It waits for its starter to write DIR/record.json, once the session's record is set up or isn't.
	const args = ["--dir", dir, "--project", project, "--repl", repl, "--lake", lake, "--await-setup", ...imports.flatMap((name) => ["--import", name])];
	return `${quote(shell)} -i -l -c ${quote(`exec ${quote(nodePath)} ${quote(helperScript)} ${args.map(quote).join(" ")}`)}`;
}

/** Every Lean session's identity, as the shared reader reads it with Lean's options. */
export const readLeanSessionIdentity = (tmux, sessionName = LEAN_SESSION_NAME) => readSessionIdentity(tmux, sessionName, LEAN_SESSION_KIND);

// What an option set only on this start's own session may hold: the values set this way are IDs and keys.
const PLAIN = /^[A-Za-z0-9_.:@-]*$/;

/**
 * Sets (or with `-u`, unsets) a session option, but in tmux itself only if the session still carries this
 * start's owner marker: the check and the change run as one tmux command, so a session that replaced this
 * one, whatever its ID, is never changed. Resolves with whether it was set.
 */
export async function setOwnedOption(tmux, { sessionId, owner }, name, value = "", flags = "-q") {
	if (!SESSION.test(sessionId) || !OWNER.test(owner) || !PLAIN.test(name) || !PLAIN.test(value) || !/^-[a-z]+$/.test(flags)) throw new Error(`${name} can't be set by the start this way.`);
	const set = `set-option ${flags} -t '${sessionId}' ${name}${flags.includes("u") ? "" : ` '${value}'`}`;
	const result = await tmux(["if-shell", "-F", "-t", sessionId, `#{==:#{${LEAN_OPTIONS.owner}},${owner}}`, set, "display-message -p PI_REPL_LEAN_NOT_OWNED"]);
	return result.code === 0 && !result.stdout.includes("PI_REPL_LEAN_NOT_OWNED");
}

/**
 * The session's shared clean record, as LFortran's start sets it up: the record-directory key first, then
 * the record, its ID in the session's tmux options, and DIR/record.json last, which tells the helper where
 * to write. Each option is set only while the session carries this start's owner marker. Resolves with a
 * warning, rather than failing the start, when it can't be set up.
 */
async function setUpLeanRecord(tmux, { sessionId, createdAt, sessionName, dir, owner, recordRoot }) {
	let options = false;
	const owned = { sessionId, owner };
	try {
		const tmuxSessionCreatedAt = Number(createdAt);
		if (!Number.isSafeInteger(tmuxSessionCreatedAt)) throw new Error("its creation time couldn't be read");
		const identity = { sessionName, tmuxSessionId: sessionId, tmuxSessionCreatedAt, runtime: "lean" };
		const recordId = createReplSessionRecordId();
		const root = getReplSessionRecordRoot(recordRoot ? { root: recordRoot } : {});
		const keys = replSessionRecordRootKeyTmux(tmux, identity);
		const bound = await bindReplSessionRecordRoot({ readKey: () => keys.readKey(), setKeyIfAbsent: (key) => setOwnedOption(tmux, owned, REPL_SESSION_RECORD_ROOT_KEY_OPTION, key, "-qo") }, { sessionName, identity }, { root });
		if (!bound.ok) throw new Error(bound.reason);
		options = true;
		// Made only in the directory just bound.
		ensureReplSessionRecord(recordId, identity, { root, rootKey: bound.key });
		if (!(await setOwnedOption(tmux, owned, REPL_SESSION_RECORD_ID_OPTION, recordId)) || !(await setOwnedOption(tmux, owned, REPL_SESSION_RECORD_VERSION_OPTION, String(REPL_SESSION_RECORD_VERSION)))) {
			throw new Error("its tmux options couldn't be set");
		}
		const fd = openSync(join(dir, RECORD_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		try { writeSync(fd, `${JSON.stringify({ recordId, root, rootKey: bound.key, identity, owner })}\n`); } finally { closeSync(fd); }
		return null;
	} catch (error) {
		if (options) for (const name of [REPL_SESSION_RECORD_ID_OPTION, REPL_SESSION_RECORD_VERSION_OPTION, REPL_SESSION_RECORD_ROOT_KEY_OPTION]) await setOwnedOption(tmux, owned, name, "", "-qu").catch(() => {});
		const reason = `the session's shared record couldn't be set up (${error.message})`;
		// record.json is written whatever happened: the helper goes ahead once it's there, without a record.
		try {
			const fd = openSync(join(dir, RECORD_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			try { writeSync(fd, `${JSON.stringify({ recording: false, reason, owner })}\n`); } finally { closeSync(fd); }
		} catch {}
		return `The session's shared record couldn't be set up (${error.message}), so its cells won't be recorded.`;
	}
}

/** The helper's hello, if it answers on DIR/h.sock as this launch's helper. */
export async function leanHelloFrom(identity, { connect = HelperClient.connect, timeoutMs = 2000 } = {}) {
	const client = await connect(join(identity.dir, LEAN_HELPER_FILES.socket), { timeoutMs });
	try {
		const hello = await client.request("hello", {}, { timeoutMs });
		if (hello?.protocol !== LEAN_HELPER_PROTOCOL_VERSION) throw new Error(`The Lean session's helper speaks protocol ${hello?.protocol}, not ${LEAN_HELPER_PROTOCOL_VERSION}; it was left alone.`);
		if (hello.launchId !== identity.owner) throw new Error("The helper on the Lean session's socket belongs to another launch; it was left alone.");
		return hello;
	} finally {
		client.close();
	}
}

const complete = (identity) => identity?.runtime === "lean" && OWNER.test(identity.owner ?? "") && Boolean(identity.dir) && Boolean(identity.project) && PANE.test(identity.helperPane ?? "");

/**
 * Waits until the helper says it's ready, or has failed, or the deadline passes: { ready, state, reason }.
 * Loading Mathlib can take most of a minute, so a start that times out leaves the session loading.
 */
export async function waitForLeanReady({ identity, deadline, signal, connect, pollMs = 200 }) {
	let last = { ready: false, state: "starting", reason: null };
	while (!signal?.aborted) {
		const marker = readReadyMarker(identity.dir);
		if (marker && marker.launchId === identity.owner && marker.state !== "ready") return { ready: false, state: marker.state, reason: marker.reason ?? null };
		try {
			const hello = await leanHelloFrom(identity, { connect, timeoutMs: 2000 });
			if (hello.state === "ready") return { ready: true, state: "ready", reason: null, hello };
			// Its reason with its state: ready.json, read before, may not have had it yet.
			last = { ready: false, state: hello.state, reason: typeof hello.reason === "string" ? hello.reason : null };
			if (!["starting", "loading"].includes(hello.state)) return last;
		} catch (error) {
			if (/left alone/.test(error.message)) return { ready: false, state: "foreign", reason: error.message };
		}
		if (Date.now() >= deadline) break;
		await sleep(pollMs);
	}
	return last;
}

/**
 * Starts the shared Lean session, or reuses the running one if it belongs to the same project.
 * `preflight` is run only when a session is to be made, before anything is created.
 */
export async function startLeanSession({
	tmux, cwd, preflight = () => preflightLean({ cwd }), shell = defaultShell(), nodePath = process.execPath, helperScript = LEAN_HELPER_SCRIPT,
	sessionName = LEAN_SESSION_NAME, root = "/tmp", uid = process.getuid(), timeoutMs = 120_000, signal, connect, recordRoot,
}) {
	const deadline = Date.now() + timeoutMs;
	const warnings = [];
	let identity = await readLeanSessionIdentity(tmux, sessionName);
	let created = false;
	let found = null;
	// This start's owner marker, for a session it makes.
	let launched = null;
	const otherProject = (project) => new Error(`${sessionName} belongs to the Lean project ${identity.project}${project ? `, not ${project}` : ""}; it was left alone. Stop it there to start one here.`);
	if (identity) {
		if (identity.runtime && identity.runtime !== "lean") throw new Error(`${sessionName} exists but runs ${identity.runtime}, not Lean; it was left alone.`);
		const project = findLeanProject(cwd);
		if (identity.project && project !== identity.project) throw otherProject(project);
	} else {
		if (signal?.aborted) throw new Error(`Starting ${sessionName} was cancelled before anything was created.`);
		found = await preflight();
		if (signal?.aborted) throw new Error(`Starting ${sessionName} was cancelled before anything was created.`);
		const owner = randomBytes(16).toString("hex");
		launched = owner;
		const dir = createSessionDir({ root, uid, owner });
		// The session is made with its helper in its one pane, and every part of its identity is set in the same
		// tmux command, so that nothing sees it without them (Pi Studio would paste into a session with no send
		// path), and this start never changes a session or pane it didn't make. The helper waits for this start's
		// go-ahead before it loads anything.
		const target = `=${sessionName}:`;
		const made = await tmux([
			"new-session", "-d", "-P", "-F", "#{session_id}\t#{session_created}\t#{window_id}\t#{pane_id}", "-s", sessionName, "-c", found.project,
			"-e", `${LEAN_OWNER_ENV}=${owner}`, leanHelperCommand({ shell, nodePath, helperScript, dir, ...found }),
			// `=NAME:`: the exact session; `=NAME` alone is taken for no target, and -q hides that.
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.sendPath, LEAN_SEND_PATH,
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.runtime, "lean",
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.owner, owner,
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.dir, dir,
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.project, found.project,
			";", "set-option", "-q", "-t", target, LEAN_OPTIONS.repl, found.repl,
			";", "set-option", "-qF", "-t", target, LEAN_OPTIONS.helperPane, "#{pane_id}",
			// Kept if the helper ends, to show why.
			";", "set-option", "-q", "-w", "-t", target, "remain-on-exit", "on",
		]);
		if (made.code !== 0) {
			try { unlinkSync(join(dir, LAUNCH_FILE)); rmdirSync(dir); } catch {}
			identity = await readLeanSessionIdentity(tmux, sessionName);
			if (!identity) throw new Error(`Failed to create tmux session ${sessionName}: ${made.stderr.trim() || made.stdout.trim() || `exit code ${made.code}`}`);
			if (identity.project && identity.project !== found.project) throw new Error(`${sessionName} was started meanwhile for ${identity.project}; it was left alone.`);
		} else {
			const [sessionId, createdAt, helperWindow, helperPane] = made.stdout.trim().split("\n")[0].split("\t");
			if (!SESSION.test(sessionId ?? "") || !/^\d+$/.test(createdAt ?? "") || !WINDOW.test(helperWindow ?? "") || !PANE.test(helperPane ?? "")) {
				throw new Error(`Could not identify the new tmux session ${sessionName}; inspect it with repl_status. It has not been stopped.`);
			}
			created = true;
			identity = await readLeanSessionIdentity(tmux, sessionName);
			const mine = identity && identity.sessionId === sessionId && identity.createdAt === createdAt && identity.owner === owner && identity.dir === dir
				&& identity.project === found.project && identity.repl === found.repl && identity.helperPane === helperPane;
			if (!mine) throw new Error(`Could not record the identity of ${sessionName}, or it changed as it started; it can't be verified to stop. Inspect it with tmux; it has not been stopped.`);
			// Part of making the session, whatever the caller's deadline or cancellation: its helper waits for
			// the record.json this writes before it loads anything.
			const recordWarning = await setUpLeanRecord(tmux, { sessionId, createdAt, sessionName, dir, owner, recordRoot });
			if (recordWarning) warnings.push(recordWarning);
		}
	}
	// From here, the session is the one first seen, by its ID and creation time (a restarted tmux server can
	// give an ID again): one ended and replaced meanwhile isn't taken for it.
	const pinned = { sessionId: identity.sessionId, createdAt: identity.createdAt };
	while (!complete(identity) && !signal?.aborted && Date.now() < deadline) {
		if (identity.runtime && identity.runtime !== "lean") break;
		await sleep(100);
		const next = await readLeanSessionIdentity(tmux, sessionName);
		if (!next || next.sessionId !== pinned.sessionId || next.createdAt !== pinned.createdAt) throw new Error(`${sessionName} ended or was replaced while it started; it was left alone. Check it with repl_status target='lean'.`);
		identity = next;
	}
	if (!complete(identity)) {
		throw new Error(identity.runtime && identity.runtime !== "lean"
			? `${sessionName} exists but runs ${identity.runtime}, not Lean; it was left alone.`
			: `${sessionName} exists but isn't a complete pi-repl Lean session yet (no owner marker, directory, project or pane); it was left alone. Inspect it with repl_status.`);
	}
	// The session this start made must still be its own; one another start was making may have named its
	// project only now.
	if (created) {
		if (identity.owner !== launched || identity.project !== found.project) throw new Error(`${sessionName} changed while it started; it has not been stopped.`);
	} else {
		const project = findLeanProject(cwd);
		if (project !== identity.project) throw otherProject(project);
	}
	const readiness = await waitForLeanReady({ identity, deadline, signal, connect });
	return { created, reused: !created, ...identity, ...readiness, preflight: found, warnings };
}

/**
 * The verified stop of the Lean session: the shared stop, with Lean's kind. Given `expected`, the identity a
 * caller checked, it stops only that session lifetime.
 */
export function stopVerifiedLeanSession({ tmux, sessionName = LEAN_SESSION_NAME, ...options }) {
	return stopVerifiedJupyterSession({ tmux, sessionName, kind: LEAN_SESSION_KIND, processName: "the Lean REPL", ...options });
}
