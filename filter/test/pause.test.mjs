import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { clearStalePause, decide, notPaused, parsePauseConfig, PauseWatcher, readPauseState, T3Reader } from "../pause.mjs";

const now = Date.parse("2026-12-18T02:00:00Z");
const iso = (offsetMinutes) => new Date(now + offsetMinutes * 60_000).toISOString();
const snoozedAt = iso(-60);
const snoozedUntil = iso(60 * 24 * 3);
const paused = { paused: true, since: iso(-59), snoozedAt, snoozedUntil, resumedAt: null, reason: `snoozed until ${snoozedUntil}` };

const owner = (at) => ({ role: "user", createdBy: "user", creationSource: "web", createdAt: at });
const delivery = (at) => ({ role: "user", createdBy: "agent", creationSource: "mcp", scheduledTaskId: "scheduled-task:intake", createdAt: at });
const worker = (at) => ({ role: "user", createdBy: "agent", creationSource: "mcp", senderThreadId: "mcp:launch:worker", createdAt: at });
const reply = (at) => ({ role: "assistant", createdBy: "agent", creationSource: "provider", createdAt: at });

describe("pause config", () => {
  it("is off without a pause key", () => {
    assert.equal(parsePauseConfig(undefined), null);
    assert.equal(parsePauseConfig(null), null);
  });

  it("applies defaults", () => {
    assert.deepEqual(parsePauseConfig({ threadId: "mcp:qitt" }), {
      threadId: "mcp:qitt",
      pollMs: 120_000,
      t3Bin: join(homedir(), ".t3/runtime/source/active/t3"),
      t3BaseDir: join(homedir(), ".t3"),
    });
  });

  it("rejects a missing thread id and a too-short poll", () => {
    assert.throws(() => parsePauseConfig({}), /threadId/);
    assert.throws(() => parsePauseConfig({ threadId: "mcp:qitt", pollSeconds: 5 }), /pollSeconds/);
    assert.throws(() => parsePauseConfig({ threadId: "mcp:qitt", t3Bin: "" }), /t3Bin/);
  });
});

describe("decide", () => {
  it("pauses when the thread is snoozed into the future", () => {
    const next = decide({ ...notPaused }, { thread: { snoozedAt, snoozedUntil } }, now);
    assert.deepEqual(next, { paused: true, since: iso(0), snoozedAt, snoozedUntil, resumedAt: null, reason: `snoozed until ${snoozedUntil}` });
  });

  it("says when a snooze has no wake time", () => {
    const next = decide({ ...notPaused }, { thread: { snoozedAt, snoozedUntil: "9999-12-31T23:59:59.000Z" } }, now);
    assert.equal(next.paused, true);
    assert.equal(next.reason, "snoozed with no wake time");
  });

  it("stays running when not snoozed, or snoozed until a time already past", () => {
    const state = { ...notPaused };
    assert.equal(decide(state, { thread: { snoozedAt: null, snoozedUntil: null } }, now), state);
    assert.equal(decide(state, { thread: { snoozedAt: iso(-120), snoozedUntil: iso(-1) } }, now), state);
  });

  it("keeps the same state object while the same snooze holds", () => {
    assert.equal(decide(paused, { thread: { snoozedAt, snoozedUntil } }, now), paused);
  });

  it("resumes when the wake time passes", () => {
    const next = decide(paused, { thread: { snoozedAt, snoozedUntil: iso(-1) } }, now);
    assert.deepEqual(next, { ...notPaused, resumedAt: iso(0), reason: "wake time passed" });
  });

  it("resumes when the owner unsnoozes it", () => {
    const next = decide(paused, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [delivery(iso(-30))] }, now);
    assert.equal(next.paused, false);
    assert.equal(next.reason, "unsnoozed");
  });

  it("resumes when the owner writes in the thread", () => {
    const next = decide(paused, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [worker(iso(-20)), owner(iso(-5)), reply(iso(-4))] }, now);
    assert.equal(next.paused, false);
    assert.equal(next.reason, "owner wrote in the thread");
  });

  it("stays paused when a worker's message woke the thread", () => {
    const next = decide(paused, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [owner(iso(-90)), worker(iso(-20)), reply(iso(-19))] }, now);
    assert.equal(next.paused, true);
    assert.match(next.reason, /woken at .* by a message from mcp:launch:worker; still paused/);
    // Seen again: no change.
    assert.equal(decide(next, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [worker(iso(-20))] }, now), next);
  });

  it("takes a new snooze as the anchor, so unsnoozing after a worker wake resumes", () => {
    const woken = decide(paused, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [worker(iso(-20))] }, now);
    const again = decide(woken, { thread: { snoozedAt: iso(-2), snoozedUntil } }, now);
    assert.equal(again.paused, true);
    assert.equal(again.snoozedAt, iso(-2));
    assert.equal(again.since, paused.since);
    const next = decide(again, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [worker(iso(-20))] }, now);
    assert.equal(next.paused, false);
    assert.equal(next.reason, "unsnoozed");
  });

  it("ignores scheduled-task deliveries and messages from before the snooze", () => {
    const next = decide(paused, { thread: { snoozedAt: null, snoozedUntil: null }, messages: [owner(iso(-120)), worker(iso(-90)), delivery(iso(-10))] }, now);
    assert.equal(next.reason, "unsnoozed");
  });
});

describe("PauseWatcher", () => {
  const dir = mkdtempSync(join(tmpdir(), "qitt-pause-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;

  it("writes the state on a change and keeps it when T3 cannot be read", async () => {
    const file = join(dir, `pause-${++n}.json`);
    const lines = [];
    let observed = { thread: { snoozedAt, snoozedUntil }, messages: [] };
    const reader = { thread: async () => (observed instanceof Error ? Promise.reject(observed) : observed) };
    const watcher = new PauseWatcher({ cfg: { threadId: "mcp:qitt" }, reader, log: (l) => lines.push(l), file, now: () => now });
    assert.equal(watcher.paused, false);
    await watcher.check();
    assert.equal(watcher.paused, true);
    assert.equal(readPauseState(file).paused, true);
    observed = new Error("T3 answered 500");
    await watcher.check();
    await watcher.check();
    assert.equal(watcher.paused, true);
    observed = { thread: { snoozedAt: null, snoozedUntil: null }, messages: [] };
    await watcher.check();
    assert.equal(watcher.paused, false);
    assert.equal(readPauseState(file).resumedAt, iso(0));
    assert.deepEqual(lines, [
      `pause: paused: snoozed until ${snoozedUntil}`,
      "pause: cannot read the qitt thread, keeping paused: T3 answered 500",
      "pause: reading the qitt thread again",
      "pause: resumed: unsnoozed",
    ]);
    // A restarted filter picks the state up from the file.
    const restarted = new PauseWatcher({ cfg: { threadId: "mcp:qitt" }, reader, log: () => {}, file, now: () => now });
    assert.equal(restarted.state.resumedAt, iso(0));
  });

  it("keeps the old state when the write fails, and retries it on the next check", async () => {
    const blocker = join(dir, `blocker-${++n}`);
    const file = join(blocker, "pause.json");
    const reader = { thread: async () => ({ thread: { snoozedAt, snoozedUntil }, messages: [] }) };
    const watcher = new PauseWatcher({ cfg: { threadId: "mcp:qitt" }, reader, log: () => {}, file, now: () => now });
    writeFileSync(blocker, "not a directory");
    await assert.rejects(watcher.check());
    assert.equal(watcher.paused, false);
    rmSync(blocker);
    mkdirSync(blocker);
    await watcher.check();
    assert.equal(watcher.paused, true);
    assert.equal(readPauseState(file).paused, true);
  });

  it("publishes a resume when pause is turned off while paused", () => {
    const file = join(dir, `pause-${++n}.json`);
    const lines = [];
    assert.equal(clearStalePause({ file, log: (l) => lines.push(l), now }), false);
    writeFileSync(file, JSON.stringify(paused));
    assert.equal(clearStalePause({ file, log: (l) => lines.push(l), now }), true);
    assert.deepEqual(readPauseState(file), { ...notPaused, resumedAt: iso(0), reason: "pause turned off in filter.json" });
    assert.equal(clearStalePause({ file, log: (l) => lines.push(l), now }), false);
    assert.deepEqual(lines, ["pause: resumed: pause turned off in filter.json"]);
  });

  it("reads a missing state file as running", () => {
    assert.deepEqual(readPauseState(join(dir, "none.json")), notPaused);
  });
});

describe("T3Reader", () => {
  const listen = (handler) =>
    new Promise((resolve) => {
      const server = createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
    });

  it("issues a read-only token, reads the thread, and re-issues after a 401", async () => {
    const seen = [];
    let reject = true;
    const server = await listen((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization, protocol: req.headers["x-t3-orchestration-protocol"] });
      if (reject) {
        reject = false;
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ projection: { thread: { id: "mcp:qitt", snoozedAt, snoozedUntil }, messages: [owner(iso(-1))] } }));
    });
    const calls = [];
    let issued = 0;
    const run = (bin, args, opts, cb) => {
      calls.push(args);
      if (args[2] === "issue") cb(null, JSON.stringify({ token: `tok-${++issued}`, sessionId: `sid-${issued}` }));
      else cb(null, "");
    };
    try {
      const reader = new T3Reader({ t3Bin: "/bin/t3", t3BaseDir: "/base", port: server.address().port, run });
      const { thread, messages } = await reader.thread("mcp:qitt", now);
      assert.equal(thread.snoozedUntil, snoozedUntil);
      assert.equal(messages.length, 1);
      assert.equal(seen.length, 2);
      assert.match(seen[0].url, /^\/api\/orchestration\/threads\/mcp%3Aqitt\/bounded\?/);
      assert.deepEqual([seen[0].auth, seen[1].auth], ["Bearer tok-1", "Bearer tok-2"]);
      assert.equal(seen[0].protocol, "2");
      assert.deepEqual(calls[0], ["auth", "session", "issue", "--ttl", "60m", "--scope", "orchestration:read", "--label", "qitt-pause", "--json", "--base-dir", "/base"]);
      // The first token was revoked when it was replaced.
      await new Promise((r) => setImmediate(r));
      assert.ok(calls.some((a) => a[2] === "revoke" && a[3] === "sid-1"));
    } finally {
      server.close();
    }
  });

  it("fails clearly when the answer is not a thread projection", async () => {
    const server = await listen((req, res) => res.writeHead(200).end("<!doctype html>"));
    const run = (bin, args, opts, cb) => cb(null, JSON.stringify({ token: "tok", sessionId: "sid" }));
    try {
      const reader = new T3Reader({ t3Bin: "/bin/t3", t3BaseDir: "/base", port: server.address().port, run });
      await assert.rejects(reader.thread("mcp:qitt", now), /not JSON/);
    } finally {
      server.close();
    }
  });
});
