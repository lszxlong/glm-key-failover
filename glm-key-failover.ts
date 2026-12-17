/**
 * glm-key-failover — per-request API-key failover for pi.
 *
 * Reads ~/.pi/keyrouter.json (same format as pi-keyrouter):
 *   { "providers": [ { "name": "<pi provider id>", "match": ["..."],
 *                      "keys": [ { "name": "primary", "value": "..." }, { "name": "backup", "value": "..." } ] } ] }
 *
 * Cooldowns are persisted to ~/.pi/keyrouter.state.json so that every pi process — including
 * one-shot runs started by schedulers — starts from a key that is not rate-limited.
 *
 *   before_provider_headers  replaces the Authorization header with the first key that is not cooling down
 *   after_provider_response  on 429/401/403 marks that key as cooling down and advances, so pi's own
 *                            retry re-sends the request with the next key and the turn does not fail
 *   message_end              refines the cooldown from the provider's reset time ("限额将在 … 重置")
 *
 * Set PI_KEYFAILOVER_DEBUG=1 to log key names (never key values) to ~/.pi/keyrouter.debug.log.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface KeyCfg {
	name: string;
	value: string;
	sha: string;
}
interface ProviderCfg {
	name: string;
	keys: KeyCfg[];
}
interface StateFile {
	version: number;
	cooldowns: Record<string, number>;
	updated_at: number;
}

/** Cooldown for a 429 whose reset time is not known yet; refined in message_end when it is. */
const COOLDOWN_429_MS = 10 * 60 * 1000;
/** Provider code 1302 is the request-rate limit; it clears within a minute. */
const COOLDOWN_RATE_LIMIT_MS = 60 * 1000;
/** 401/403 mean the key itself is not usable. */
const COOLDOWN_AUTH_MS = 24 * 60 * 60 * 1000;
/** Grace added on top of the provider's announced reset time. */
const RESET_GRACE_MS = 30 * 1000;
/** Marks the automatic retry we send, so it does not reset its own retry budget. */
const RETRY_PREFIX = "[key-failover] ";
const RETRY_PROMPT =
	`${RETRY_PREFIX}上一轮请求因为所用 API key 的套餐用量触顶而中断，现已切换到另一把 key。` +
	"请从中断处继续完成上面的任务；如果还没开始，就按上面的任务说明开始。不要重复已经完成的工作。";

const fmt = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });

export default function (pi: any) {
	const dir = path.join(os.homedir(), ".pi");
	const configPath = path.join(dir, "keyrouter.json");
	const statePath = path.join(dir, "keyrouter.state.json");
	const debug = process.env.PI_KEYFAILOVER_DEBUG === "1";

	let providers: ProviderCfg[] = [];
	let configMtime = -1;
	let state: StateFile = { version: 1, cooldowns: {}, updated_at: 0 };
	let stateMtime = -2;
	/** provider name -> fingerprint of the key this process is currently sending */
	const active: Record<string, string> = {};
	/** key that received the latest failed response in the current run */
	let lastPenalized: { provider: string; sha: string } | null = null;
	/** prompt that started the current task, and how many automatic retries it has used */
	let taskPrompt = "";
	let retries = 0;

	const log = (msg: string) => {
		if (!debug) return;
		try {
			fs.appendFileSync(
				path.join(dir, "keyrouter.debug.log"),
				`${new Date().toISOString()} pid=${process.pid} ${msg}\n`,
			);
		} catch {}
	};
	const shaOf = (value: string) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
	const cooldownUntil = (sha: string) => state.cooldowns[sha] ?? 0;

	function loadConfig() {
		try {
			const mtime = fs.statSync(configPath).mtimeMs;
			if (mtime === configMtime) return;
			configMtime = mtime;
			const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
			providers = (Array.isArray(raw?.providers) ? raw.providers : [])
				.filter((p: any) => typeof p?.name === "string" && Array.isArray(p?.keys))
				.map((p: any) => ({
					name: p.name,
					keys: p.keys
						.filter((k: any) => typeof k?.value === "string" && k.value)
						.map((k: any) => ({ name: String(k?.name ?? ""), value: k.value, sha: shaOf(k.value) })),
				}))
				.filter((p: ProviderCfg) => p.keys.length > 0);
			log(`config loaded: ${providers.map((p) => `${p.name}(${p.keys.length})`).join(", ") || "none"}`);
		} catch (err: any) {
			providers = [];
			configMtime = -1;
			if (err?.code !== "ENOENT") log(`config error: ${err?.message}`);
		}
	}

	function loadState() {
		try {
			const mtime = fs.statSync(statePath).mtimeMs;
			if (mtime === stateMtime) return;
			stateMtime = mtime;
			const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
			state = {
				version: 1,
				cooldowns: raw?.cooldowns && typeof raw.cooldowns === "object" ? raw.cooldowns : {},
				updated_at: Number(raw?.updated_at) || 0,
			};
		} catch (err: any) {
			state = { version: 1, cooldowns: {}, updated_at: 0 };
			stateMtime = -2;
			if (err?.code !== "ENOENT") log(`state read: ${err?.message}`);
		}
	}

	function saveState() {
		try {
			// Keep cooldowns another process wrote in the meantime.
			try {
				const disk = JSON.parse(fs.readFileSync(statePath, "utf8"));
				for (const [sha, until] of Object.entries(disk?.cooldowns ?? {})) {
					if (typeof until === "number" && until > cooldownUntil(sha)) state.cooldowns[sha] = until;
				}
			} catch {}
			const now = Date.now();
			for (const [sha, until] of Object.entries(state.cooldowns)) {
				if (until <= now) delete state.cooldowns[sha];
			}
			state.updated_at = now;
			const tmp = `${statePath}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
			fs.renameSync(tmp, statePath);
			stateMtime = fs.statSync(statePath).mtimeMs;
		} catch (err: any) {
			log(`state write: ${err?.message}`);
		}
	}

	function providerFor(name: string | undefined): ProviderCfg | undefined {
		if (!name) return undefined;
		loadConfig();
		return providers.find((p) => p.name === name);
	}

	/** First configured key that is usable; if all are cooling down, the one that frees up first. */
	function choose(p: ProviderCfg, avoidSha?: string): KeyCfg | undefined {
		const now = Date.now();
		const usable = p.keys.filter((k) => k.sha !== avoidSha && cooldownUntil(k.sha) <= now);
		if (usable.length > 0) return usable[0];
		return [...p.keys].sort((a, b) => cooldownUntil(a.sha) - cooldownUntil(b.sha))[0];
	}

	pi.on("session_start", async () => {
		loadConfig();
		loadState();
	});

	pi.on("before_agent_start", (event: any) => {
		lastPenalized = null;
		// Our own retry must not reset the retry budget of the task it retries.
		if (event?.messageType === "user" && !String(event.prompt ?? "").startsWith(RETRY_PREFIX)) {
			taskPrompt = String(event.prompt ?? "");
			retries = 0;
		}
	});

	pi.on("turn_end", (event: any) => {
		// The task made progress, so a later failure deserves a fresh retry.
		if (event?.message?.stopReason !== "error") retries = 0;
	});

	pi.on("before_provider_headers", (event: any, ctx: any) => {
		const p = providerFor(ctx?.model?.provider);
		if (!p || !event?.headers) return;
		loadState();
		if (!p.keys.some((k) => k.sha === active[p.name]) || cooldownUntil(active[p.name]) > Date.now()) {
			const next = choose(p);
			if (!next) return;
			if (active[p.name] !== next.sha) log(`${p.name}: key -> "${next.name}"`);
			active[p.name] = next.sha;
		}
		const key = p.keys.find((k) => k.sha === active[p.name]);
		if (!key) return;
		const header = Object.keys(event.headers).find((h) => h.toLowerCase() === "authorization") ?? "Authorization";
		event.headers[header] = `Bearer ${key.value}`;
		log(`${p.name}: request with "${key.name}"`);
	});

	pi.on("after_provider_response", (event: any, ctx: any) => {
		const status = Number(event?.status);
		if (status !== 429 && status !== 401 && status !== 403) return;
		const p = providerFor(ctx?.model?.provider);
		if (!p) return;
		const failed = p.keys.find((k) => k.sha === active[p.name]);
		if (!failed) return;
		loadState();
		const ms = status === 429 ? COOLDOWN_429_MS : COOLDOWN_AUTH_MS;
		state.cooldowns[failed.sha] = Math.max(cooldownUntil(failed.sha), Date.now() + ms);
		lastPenalized = { provider: p.name, sha: failed.sha };
		const next = choose(p, failed.sha) ?? failed;
		active[p.name] = next.sha;
		saveState();
		log(`${p.name}: HTTP ${status} on "${failed.name}" -> key -> "${next.name}"`);
		if (ctx?.mode === "tui") {
			ctx.ui?.notify(`🔑 key failover: ${p.name} "${failed.name}" → "${next.name}" (HTTP ${status})`, "warning");
		}
	});

	pi.on("message_end", (event: any, ctx: any) => {
		const msg = event?.message;
		if (msg?.role !== "assistant" || msg?.stopReason !== "error" || !msg?.errorMessage) return;
		const p = providerFor(ctx?.model?.provider);
		if (!p || !lastPenalized || lastPenalized.provider !== p.name) return;
		const failed = p.keys.find((k) => k.sha === lastPenalized.sha);
		if (!failed) return;
		const text = String(msg.errorMessage);
		const code = /"code"\s*:\s*"?(\d{3,5})"?/.exec(text)?.[1];

		// Refine the cooldown with the provider's own reset time.
		loadState();
		const reset = /限额将在\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*重置/.exec(text);
		if (reset) {
			const t = new Date(`${reset[1]}T${reset[2]}`).getTime();
			if (Number.isFinite(t)) state.cooldowns[failed.sha] = t + RESET_GRACE_MS;
		} else if (code === "1302") {
			state.cooldowns[failed.sha] = Date.now() + COOLDOWN_RATE_LIMIT_MS;
		}
		saveState();
		const until = cooldownUntil(failed.sha);
		log(`${p.name}: code ${code ?? "?"} on "${failed.name}" -> cooldown until ${fmt(until)}`);

		// pi does not retry a usage-cap error (code 1308) because it resets after hours. The run
		// failed on a key we have moved off, so start a follow-up run on the next key.
		if (active[p.name] !== failed.sha && taskPrompt && retries < p.keys.length - 1) {
			retries++;
			log(`${p.name}: automatic retry ${retries} on "${p.keys.find((k) => k.sha === active[p.name])?.name}"`);
			if (ctx?.mode === "tui") ctx.ui?.notify(`🔑 key failover: 已切换 key，自动重试本次任务`, "warning");
			try {
				// sendUserMessage is synchronous in some pi versions and async in others.
				Promise.resolve(pi.sendUserMessage(RETRY_PROMPT, { deliverAs: "followUp" })).catch((err: any) =>
					log(`retry send: ${err?.message}`),
				);
			} catch (err: any) {
				log(`retry send: ${err?.message}`);
			}
		}
	});

	pi.registerCommand("keyrouter", {
		description: "Show API-key failover status",
		handler: async (_args: string, ctx: any) => {
			loadConfig();
			stateMtime = -2;
			loadState();
			const lines = [`🔑 key failover: ${providers.length > 0 ? "active" : "no config found"}`];
			const now = Date.now();
			for (const p of providers) {
				for (const k of p.keys) {
					const until = cooldownUntil(k.sha);
					const mark = active[p.name] === k.sha ? "→" : "•";
					lines.push(`  ${p.name} ${mark} ${k.name}: ${until > now ? `cooldown until ${fmt(until)}` : "ok"}`);
				}
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
