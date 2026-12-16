import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pocketAgentsDraft from "./pocket-agents-draft";

type Handler = (event: unknown, ctx: unknown) => unknown;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const firstId = "01a0d672-6e13-706e-b105-adc7bf150800";
const secondId = "01a0d672-6e13-706e-b105-adc7bf150801";

let home: string;
let previousHome: string | undefined;
let editors: string;
let handlers: Map<string, Handler>;
let text: string;

function context(id: string, overrides: Record<string, unknown> = {}) {
	return {
		mode: "tui",
		hasUI: true,
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => id },
		ui: {
			getEditorText: () => text,
			setEditorText: (value: string) => {
				text = value;
			},
		},
		...overrides,
	};
}

const fire = (event: string, ctx: unknown) => handlers.get(event)!({}, ctx);

function ask(id: string, request: string): Promise<unknown> {
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	const socket = net.createConnection(path.join(editors, `${id}.sock`));
	let reply = "";
	socket.setEncoding("utf8");
	socket.on("error", reject);
	socket.on("data", (chunk: string) => (reply += chunk));
	socket.on("end", () => resolve(JSON.parse(reply)));
	socket.on("connect", () => {
		socket.write(request);
		// A request without a newline ends at the client's half-close.
		if (!request.endsWith("\n")) socket.end();
	});
	socket.allowHalfOpen = true;
	return promise;
}

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "pd-"));
	previousHome = process.env.HOME;
	process.env.HOME = home;
	editors = path.join(home, ".local/state/pocket-agents/editors");
	handlers = new Map();
	text = "";
	pocketAgentsDraft({ on: (event, handler) => void handlers.set(event, handler) });
});

afterEach(async () => {
	await fire("session_shutdown", {});
	process.env.HOME = previousHome;
	fs.rmSync(home, { recursive: true, force: true });
});

describe("pocket agents draft extension", () => {
	test("serves get and clear on a private per-session socket", async () => {
		text = "half-written\nplan";
		await fire("session_start", context(firstId));
		expect(fs.statSync(editors).mode & 0o777).toBe(0o700);
		expect(fs.statSync(path.join(editors, `${firstId}.sock`)).mode & 0o777).toBe(0o600);

		expect(await ask(firstId, '{"op":"get"}\n')).toEqual({ session_id: firstId, text });
		// A draft edited after Pocket read it is never cleared.
		expect(await ask(firstId, JSON.stringify({ op: "clear", sha256: sha("older draft") }) + "\n")).toEqual({
			changed: true,
		});
		expect(text).toBe("half-written\nplan");
		expect(await ask(firstId, JSON.stringify({ op: "clear", sha256: sha(text) }) + "\n")).toEqual({ cleared: true });
		expect(text).toBe("");
		expect(await ask(firstId, '{"op":"get"}')).toEqual({ session_id: firstId, text: "" });
	});

	test("accepts no other operation or shape", async () => {
		text = "keep";
		await fire("session_start", context(firstId));
		for (const request of [
			'{"op":"set","text":"x"}',
			'{"op":"get","text":"x"}',
			'{"op":"clear"}',
			`{"op":"clear","sha256":"${sha("keep").toUpperCase()}"}`,
			'{"op":"clear","sha256":"nope"}',
			'["get"]',
			"not json",
		]) {
			const reply = (await ask(firstId, request + "\n")) as { error?: string };
			expect(reply.error).toBeString();
		}
		expect(text).toBe("keep");
	});

	test("replaces the socket on a new session and removes it on shutdown", async () => {
		await fire("session_start", context(firstId));
		await fire("session_switch", context(secondId));
		expect(fs.readdirSync(editors)).toEqual([`${secondId}.sock`]);
		expect(await ask(secondId, '{"op":"get"}\n')).toEqual({ session_id: secondId, text: "" });
		await fire("session_shutdown", {});
		expect(fs.readdirSync(editors)).toEqual([]);
	});

	test("takes over a stale socket file left by a crashed process", async () => {
		fs.mkdirSync(editors, { recursive: true, mode: 0o700 });
		const file = path.join(editors, `${firstId}.sock`);
		const crashed = Bun.spawn(
			["bun", "-e", 'require("net").createServer().listen(process.argv[1], () => console.log("up")); setInterval(() => {}, 1000);', file],
			{ stdout: "pipe" },
		);
		await crashed.stdout.getReader().read();
		crashed.kill(9);
		await crashed.exited;
		expect(fs.lstatSync(file).isSocket()).toBe(true);
		await fire("session_start", context(firstId));
		expect(await ask(firstId, '{"op":"get"}\n')).toEqual({ session_id: firstId, text: "" });
	});

	test("stays off for subagents, non-TUI modes, and unsafe session IDs", async () => {
		await fire("session_start", context(firstId, { agent: { kind: "sub" } }));
		await fire("session_start", context(firstId, { mode: "rpc" }));
		await fire("session_start", context("../escape"));
		expect(fs.existsSync(editors)).toBe(false);
	});

	test("refuses an editors directory that is not private", async () => {
		fs.mkdirSync(editors, { recursive: true, mode: 0o755 });
		fs.chmodSync(editors, 0o755);
		const notices: string[] = [];
		const ctx = context(firstId);
		ctx.ui = { ...ctx.ui, notify: (message: string) => void notices.push(message) } as typeof ctx.ui;
		await fire("session_start", ctx);
		expect(fs.readdirSync(editors)).toEqual([]);
		expect(notices).toHaveLength(1);
	});
});
