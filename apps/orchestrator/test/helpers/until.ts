import assert from "node:assert/strict";
import { sleep } from "../../src/lib/event.js";

/** Long enough for a process to start on a machine busy with every other test file. */
const DEADLINE_MS = 30_000;

/** Waits until `holds` answers true; fails, naming `what` was awaited, when it still does not at the deadline. */
export async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!(await holds())) {
    assert.ok(Date.now() < deadline, `waited ${DEADLINE_MS / 1000} s: ${what}`);
    await sleep(10);
  }
}
