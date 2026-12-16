// Pause gate. The hook filter watches the qitt thread and writes ~/.local/state/qitt/pause.json
// (filter/pause.mjs): paused while the thread is snoozed. The bridge reads that file only.
//
//   - Paused at start: it does not connect to Slack, and checks the file every intervalMs until
//     the pause ends.
//   - Paused while running: it exits; its supervisor (bin/qitt-bridge) restarts it, and it waits.
//   - After a pause it starts fresh: search, the reconciler and saved-for-later skip what came in
//     while paused, so qitt is not handed the pause in one large batch. Which resume was handled
//     is kept in bridge-pause.json, so a restart does not start fresh twice and a resume that
//     happened while the bridge was down is still handled.
//
// No file means no pause. A file that cannot be read keeps the last state seen.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const pauseFilePath = (home) => join(home, ".local/state/qitt/pause.json");
export const handledFilePath = (home, dryRun) => join(home, `.local/state/qitt/bridge-pause${dryRun ? ".dry-run" : ""}.json`);

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    return undefined;
  }
};

export class PauseGate {
  constructor({ file, handledFile, log = () => {}, intervalMs = 15_000, wait = sleep }) {
    Object.assign(this, { file, handledFile, log, intervalMs, wait });
    this.state = { paused: false };
    this.timer = undefined;
  }

  // The pause file now, or the last one read when it cannot be read.
  read() {
    const raw = readJson(this.file);
    if (raw !== undefined) this.state = { paused: raw.paused === true, since: raw.since ?? null, reason: raw.reason ?? null, resumedAt: raw.resumedAt ?? null };
    return this.state;
  }

  // Resolves once qitt is not paused.
  async untilRunning() {
    if (!this.read().paused) return;
    this.log(`paused since ${this.state.since} (${this.state.reason}); not connecting to Slack until qitt resumes`);
    while (this.read().paused) await this.wait(this.intervalMs);
    this.log(`qitt resumed: ${this.state.reason}`);
  }

  // A resume this bridge has not started fresh after yet.
  freshStartDue() {
    const { resumedAt } = this.read();
    return resumedAt != null && readJson(this.handledFile)?.resumedAt !== resumedAt;
  }

  markFresh() {
    mkdirSync(dirname(this.handledFile), { recursive: true });
    const tmp = `${this.handledFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ resumedAt: this.state.resumedAt }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.handledFile);
  }

  // Calls onPause once when qitt becomes paused.
  watch(onPause) {
    this.timer = setInterval(() => {
      if (!this.read().paused) return;
      clearInterval(this.timer);
      onPause(this.state);
    }, this.intervalMs);
  }
}
