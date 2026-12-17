// Pause qitt while its thread is snoozed in T3 Code. The hook filter runs this watcher because the
// filter is always up, even when the Slack bridge is not.
//
// Every pollSeconds it reads the qitt thread from the local T3 server and writes the outcome to
// ~/.local/state/qitt/pause.json. While that file says paused, the filter answers webhook
// deliveries with 202 without forwarding them, the Slack bridge stays disconnected, and the sweep
// prompt skips its run. So nothing reaches qitt and nothing is queued: what arrives while paused
// is dropped, and after the pause qitt starts from new traffic.
//
// Snooze is the trigger, not settle. T3 un-settles a thread on any message, including the webhook
// deliveries that feed qitt, and settling unpins it. A snoozed thread wakes only when its wake
// time passes, when the owner unsnoozes it, or on a message that is not from a scheduled task or a
// T3 monitor. Worker reports are such messages, so a worker finishing during a pause would wake
// qitt. A wake like that does not resume: qitt stays paused until the owner writes in the thread,
// or snoozes and unsnoozes it again.
//
// T3 access: a bearer token with only orchestration:read, issued by the T3 CLI (`t3 auth session
// issue`) for an hour and renewed before it expires. The thread is read from
// /api/orchestration/threads/<id>/bounded, which is T3's internal HTTP API (protocol 2). If a read
// fails, the state stays as it was and the failure is logged once until a read succeeds.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const expandHome = (path) => path.replace(/^~(?=\/|$)/, homedir());

export const pauseStatePath = (home = homedir()) => join(home, ".local/state/qitt/pause.json");

// filter.json `pause`: absent or null turns the watcher off.
export const parsePauseConfig = (raw) => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("pause must be an object");
  if (typeof raw.threadId !== "string" || raw.threadId === "") throw new Error("pause.threadId must be the qitt thread id");
  const poll = raw.pollSeconds ?? 120;
  if (typeof poll !== "number" || !(poll >= 30)) throw new Error("pause.pollSeconds must be a number, at least 30");
  for (const key of ["t3Bin", "t3BaseDir"]) {
    if (raw[key] !== undefined && (typeof raw[key] !== "string" || raw[key] === "")) throw new Error(`pause.${key} must be a path`);
  }
  return {
    threadId: raw.threadId,
    pollMs: poll * 1000,
    t3Bin: expandHome(raw.t3Bin ?? "~/.t3/runtime/source/active/t3"),
    t3BaseDir: expandHome(raw.t3BaseDir ?? "~/.t3"),
  };
};

const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const after = (iso, anchor) => ms(iso) > ms(anchor);

// T3 stores a snooze with no wake time as the end of year 9999.
const snoozeReason = (until) => (until.startsWith("9999-") ? "snoozed with no wake time" : `snoozed until ${until}`);

export const notPaused = { paused: false, since: null, snoozedAt: null, snoozedUntil: null, resumedAt: null, reason: null };

// The next pause state, from the previous one and what T3 shows now. Pure.
//   thread: { snoozedAt, snoozedUntil } of the qitt thread
//   messages: its recent messages, { role, createdBy, scheduledTaskId, senderThreadId, createdAt }
export const decide = (state, { thread, messages = [] }, now) => {
  const at = new Date(now).toISOString();
  const snoozed = thread.snoozedUntil != null && ms(thread.snoozedUntil) > now;
  if (snoozed) {
    if (!state.paused) {
      return { paused: true, since: at, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil, resumedAt: state.resumedAt, reason: snoozeReason(thread.snoozedUntil) };
    }
    // Snoozed again, possibly after a worker woke it: that snooze is the new anchor.
    if (thread.snoozedAt === state.snoozedAt && thread.snoozedUntil === state.snoozedUntil) return state;
    return { ...state, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil, reason: snoozeReason(thread.snoozedUntil) };
  }
  if (!state.paused) return state;

  const resume = (why) => ({ ...notPaused, resumedAt: at, reason: why });
  // The wake time passed. T3 can leave snoozedUntil set once it is in the past.
  if (thread.snoozedUntil != null && thread.snoozedAt === state.snoozedAt) return resume("wake time passed");

  const since = messages.filter((m) => m.role === "user" && after(m.createdAt, state.snoozedAt));
  if (since.some((m) => m.createdBy === "user")) return resume("owner wrote in the thread");
  const woke = since.find((m) => m.createdBy !== "user" && m.scheduledTaskId == null);
  if (woke) {
    const reason = `woken at ${woke.createdAt} by a message from ${woke.senderThreadId ?? "an agent"}; still paused until the owner writes in the thread or snoozes and unsnoozes it`;
    return state.reason === reason ? state : { ...state, reason };
  }
  return resume("unsnoozed");
};

export const readPauseState = (file = pauseStatePath()) => {
  try {
    return { ...notPaused, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch (err) {
    if (err.code === "ENOENT") return { ...notPaused };
    throw err;
  }
};

const writePauseState = (file, state) => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
};

// With pause turned off in filter.json, a paused state left in the file would keep the bridge and
// the sweep paused with nothing to resume them: publish a resume instead. True when it did.
export const clearStalePause = ({ file = pauseStatePath(), log = () => {}, now = Date.now() } = {}) => {
  let state;
  try {
    state = readPauseState(file);
  } catch (err) {
    log(`pause: cannot read ${file}: ${err.message}`);
    return false;
  }
  if (!state.paused) return false;
  const next = { ...notPaused, resumedAt: new Date(now).toISOString(), reason: "pause turned off in filter.json" };
  writePauseState(file, next);
  log(`pause: resumed: ${next.reason}`);
  return true;
};

// Reads one thread from the local T3 server with a short-lived read-only token.
export class T3Reader {
  constructor({ t3Bin, t3BaseDir, port, ttlMinutes = 60, run = execFile, timeoutMs = 15_000 }) {
    Object.assign(this, { t3Bin, t3BaseDir, port, ttlMinutes, run, timeoutMs });
    this.token = undefined; // { token, sessionId, renewAt }
  }

  #cli(args) {
    return new Promise((resolve, reject) =>
      this.run(this.t3Bin, [...args, "--base-dir", this.t3BaseDir], { timeout: 30_000 }, (err, stdout) =>
        err ? reject(new Error(`t3 ${args.slice(0, 3).join(" ")} failed: ${err.code ?? err.message}`)) : resolve(stdout),
      ),
    );
  }

  async #token(now) {
    if (this.token && now < this.token.renewAt) return this.token.token;
    const old = this.token;
    const issued = JSON.parse(
      await this.#cli(["auth", "session", "issue", "--ttl", `${this.ttlMinutes}m`, "--scope", "orchestration:read", "--label", "qitt-pause", "--json"]),
    );
    if (typeof issued?.token !== "string") throw new Error("t3 auth session issue returned no token");
    this.token = { token: issued.token, sessionId: issued.sessionId, renewAt: now + (this.ttlMinutes - 10) * 60_000 };
    if (old?.sessionId) this.#cli(["auth", "session", "revoke", old.sessionId]).catch(() => {});
    return this.token.token;
  }

  #get(path, token) {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: this.port, path, headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        },
      );
      req.setTimeout(this.timeoutMs, () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end();
    });
  }

  // { thread, messages } of threadId.
  async thread(threadId, now = Date.now()) {
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded?deferWork=true&deferTurns=true&pruneOffWindowMessages=true&compactItemBodies=true`;
    let res = await this.#get(path, await this.#token(now));
    if (res.status === 401) {
      this.token.renewAt = 0; // re-issue, and revoke the rejected session
      res = await this.#get(path, await this.#token(now));
    }
    if (res.status !== 200) throw new Error(`T3 answered ${res.status}`);
    let projection;
    try {
      projection = JSON.parse(res.body)?.projection;
    } catch {
      throw new Error("T3 answered something that is not JSON (has its API changed?)");
    }
    if (!projection?.thread || projection.thread.id !== threadId) throw new Error("T3's answer has no thread projection (has its API changed?)");
    return { thread: projection.thread, messages: projection.messages ?? [] };
  }
}

export class PauseWatcher {
  constructor({ cfg, reader, log, file = pauseStatePath(), now = () => Date.now() }) {
    Object.assign(this, { cfg, reader, log, file, now });
    this.state = readPauseState(file);
    this.failing = undefined; // last failure logged
    this.timer = undefined;
  }

  get paused() {
    return this.state.paused;
  }

  async check() {
    const now = this.now();
    let observed;
    try {
      observed = await this.reader.thread(this.cfg.threadId, now);
    } catch (err) {
      if (this.failing !== err.message) this.log(`pause: cannot read the qitt thread, keeping ${this.state.paused ? "paused" : "running"}: ${err.message}`);
      this.failing = err.message;
      return this.state;
    }
    if (this.failing !== undefined) this.log("pause: reading the qitt thread again");
    this.failing = undefined;
    const next = decide(this.state, observed, now);
    if (next !== this.state) {
      if (next.paused !== this.state.paused) this.log(`pause: ${next.paused ? "paused" : "resumed"}: ${next.reason}`);
      else if (next.reason !== this.state.reason) this.log(`pause: ${next.reason}`);
      // Written before it is kept: a failed write leaves the old state, and the next check retries.
      writePauseState(this.file, next);
      this.state = next;
    }
    return this.state;
  }

  start() {
    const tick = () =>
      this.check()
        .catch((err) => this.log(`pause: check failed: ${err.message}`))
        .finally(() => (this.timer = setTimeout(tick, this.cfg.pollMs)));
    tick();
  }
}
