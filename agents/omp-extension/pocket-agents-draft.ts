// managed by Pocket scripts/host/install-agents.sh; reinstalling or updating Pocket overwrites this file.
// POCKET_AGENTS_DRAFT_EXTENSION=1
//
// Lets pocket-agents see and clear the unsent draft in this omp session's composer, so a message
// sent from the phone is not submitted together with a draft Pocket never showed.
// One Unix socket per interactive main session, named by the session ID. One JSON request per
// connection, newline-terminated. Operations: {"op":"get"} and {"op":"clear","sha256":"<hex>"}.

import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

type EditorUI = {
	getEditorText(): string;
	setEditorText(text: string): void;
	notify?(message: string, type?: string): void;
};

type HandlerContext = {
	mode?: string;
	hasUI?: boolean;
	agent?: { kind?: string };
	ui: EditorUI;
	sessionManager: { getSessionId(): string };
};

type ExtensionAPI = {
	on(event: string, handler: (event: unknown, ctx: HandlerContext) => unknown): void;
};

type Binding = { id: string; file: string; server: net.Server; dev: number; ino: number; ui: EditorUI };

const sessionIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const maxRequestBytes = 4096;
const requestTimeoutMs = 1000;

async function ensurePrivateDir(dir: string): Promise<void> {
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const info = await fs.promises.lstat(dir);
	if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o700) {
		throw new Error(`${dir} must be a directory owned by this user with mode 0700`);
	}
}

function listen(server: net.Server, file: string): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.once("error", reject);
	server.listen(file, () => {
		server.off("error", reject);
		resolve();
	});
	return promise;
}

function sameFile(file: string, binding: Pick<Binding, "dev" | "ino">): boolean {
	try {
		const info = fs.lstatSync(file);
		return info.isSocket() && info.dev === binding.dev && info.ino === binding.ino;
	} catch {
		return false;
	}
}

function handle(line: string, binding: Binding): unknown {
	let request: unknown;
	try {
		request = JSON.parse(line);
	} catch {
		return { error: "invalid request" };
	}
	if (typeof request !== "object" || request === null || Array.isArray(request)) {
		return { error: "invalid request" };
	}
	const { op, ...rest } = request as Record<string, unknown>;
	const keys = Object.keys(rest);
	try {
		if (op === "get" && keys.length === 0) {
			return { session_id: binding.id, text: binding.ui.getEditorText() };
		}
		if (op === "clear" && keys.length === 1 && keys[0] === "sha256") {
			const expected = rest.sha256;
			if (typeof expected !== "string" || !sha256Pattern.test(expected)) return { error: "invalid request" };
			const text = binding.ui.getEditorText();
			if (createHash("sha256").update(text).digest("hex") !== expected) return { changed: true };
			binding.ui.setEditorText("");
			return binding.ui.getEditorText() === "" ? { cleared: true } : { error: "unavailable" };
		}
	} catch {
		return { error: "unavailable" };
	}
	return { error: "unsupported" };
}

export default function pocketAgentsDraft(pi: ExtensionAPI): void {
	let binding: Binding | undefined;
	// Binding changes run one at a time: switching sessions quickly must not interleave listens.
	let queue: Promise<void> = Promise.resolve();
	const enqueue = (work: () => Promise<void>) => {
		queue = queue.then(work, work);
		return queue;
	};

	process.on("exit", () => {
		if (binding && sameFile(binding.file, binding)) fs.rmSync(binding.file, { force: true });
	});

	async function release(): Promise<void> {
		const old = binding;
		binding = undefined;
		if (!old) return;
		const closed = Promise.withResolvers<void>();
		old.server.close(() => closed.resolve());
		await closed.promise;
		// close() unlinks the path; make sure, without removing a socket another process created since.
		if (sameFile(old.file, old)) fs.rmSync(old.file, { force: true });
	}

	async function bind(id: string, ui: EditorUI): Promise<void> {
		const dir = path.join(process.env.HOME || os.homedir(), ".local/state/pocket-agents/editors");
		await ensurePrivateDir(dir);
		const file = path.join(dir, `${id}.sock`);
		try {
			// A leftover socket from a crashed omp with the same session ID.
			if ((await fs.promises.lstat(file)).isSocket()) await fs.promises.rm(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const created: Binding = { id, file, ui, dev: 0, ino: 0, server: undefined as unknown as net.Server };
		created.server = net.createServer((socket) => {
			let received = "";
			let done = false;
			const finish = (line: string) => {
				if (done) return;
				done = true;
				socket.end(`${JSON.stringify(handle(line, created))}\n`);
			};
			socket.setEncoding("utf8");
			socket.setTimeout(requestTimeoutMs, () => socket.destroy());
			socket.on("error", () => socket.destroy());
			socket.on("data", (chunk: string) => {
				received += chunk;
				if (Buffer.byteLength(received) > maxRequestBytes) {
					socket.destroy();
					return;
				}
				const end = received.indexOf("\n");
				if (end >= 0) finish(received.slice(0, end));
			});
			socket.on("end", () => finish(received));
		});
		await listen(created.server, file);
		try {
			await fs.promises.chmod(file, 0o600);
			const info = await fs.promises.lstat(file);
			created.dev = info.dev;
			created.ino = info.ino;
		} catch (error) {
			created.server.close();
			throw error;
		}
		binding = created;
	}

	function sync(ctx: HandlerContext): Promise<void> {
		// Subagents share this process but not the composer; non-TUI modes have no real composer.
		if (ctx.mode !== "tui" || ctx.hasUI === false || (ctx.agent && ctx.agent.kind !== "main")) {
			return Promise.resolve();
		}
		let id: unknown;
		try {
			id = ctx.sessionManager.getSessionId();
		} catch {
			id = undefined;
		}
		return enqueue(async () => {
			if (typeof id !== "string" || !sessionIdPattern.test(id)) return release();
			if (binding?.id === id) {
				binding.ui = ctx.ui;
				return;
			}
			await release();
			try {
				await bind(id, ctx.ui);
			} catch (error) {
				ctx.ui.notify?.(`Pocket draft check is off: ${(error as Error).message}`, "warning");
			}
		});
	}

	pi.on("session_start", (_event, ctx) => sync(ctx));
	pi.on("session_switch", (_event, ctx) => sync(ctx));
	pi.on("session_branch", (_event, ctx) => sync(ctx));
	pi.on("session_shutdown", () => enqueue(release));
}
