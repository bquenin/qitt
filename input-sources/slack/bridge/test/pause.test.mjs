import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PauseGate } from "../lib/pause.mjs";

describe("PauseGate", () => {
  const dir = mkdtempSync(join(tmpdir(), "qitt-bridge-pause-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;
  const setup = () => {
    const file = join(dir, `pause-${++n}.json`);
    const handledFile = join(dir, `handled-${n}.json`);
    const lines = [];
    const write = (state) => writeFileSync(file, JSON.stringify(state));
    return { file, handledFile, lines, write };
  };

  it("does not wait without a pause file", async () => {
    const { file, handledFile } = setup();
    const gate = new PauseGate({ file, handledFile, wait: async () => assert.fail("waited") });
    await gate.untilRunning();
    assert.equal(gate.freshStartDue(), false);
  });

  it("waits while paused and resolves once qitt resumes", async () => {
    const { file, handledFile, lines, write } = setup();
    write({ paused: true, since: "2026-12-18T02:00:00Z", reason: "snoozed until Monday" });
    let waits = 0;
    const gate = new PauseGate({
      file,
      handledFile,
      log: (l) => lines.push(l),
      wait: async () => {
        if (++waits === 2) write({ paused: false, resumedAt: "2026-12-21T16:00:00Z", reason: "wake time passed" });
      },
    });
    await gate.untilRunning();
    assert.equal(waits, 2);
    assert.deepEqual(lines, [
      "paused since 2026-12-18T02:00:00Z (snoozed until Monday); not connecting to Slack until qitt resumes",
      "qitt resumed: wake time passed",
    ]);
  });

  it("starts fresh once per resume, also after a restart", () => {
    const { file, handledFile, write } = setup();
    write({ paused: false, resumedAt: "2026-12-21T16:00:00Z" });
    const gate = new PauseGate({ file, handledFile });
    assert.equal(gate.freshStartDue(), true);
    gate.markFresh();
    assert.equal(gate.freshStartDue(), false);
    assert.equal(new PauseGate({ file, handledFile }).freshStartDue(), false);
    write({ paused: false, resumedAt: "2026-12-28T16:00:00Z" });
    assert.equal(gate.freshStartDue(), true);
  });

  it("keeps the last state when the file cannot be parsed", () => {
    const { file, handledFile, write } = setup();
    write({ paused: true, since: "x", reason: "y" });
    const gate = new PauseGate({ file, handledFile });
    assert.equal(gate.read().paused, true);
    writeFileSync(file, "{not json");
    assert.equal(gate.read().paused, true);
  });
});
