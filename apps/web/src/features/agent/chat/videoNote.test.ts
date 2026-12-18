import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVideoNote, videoNoteTitle } from "./videoNote";

const ready = { id: "vid_1", status: "ready", home_path: "/home/a_1/videos/vid_1.mp4", bytes: 20, cost_usd: 3.2, prompt: "a fox" };

test("a Video message's text reads as its job, and any other text as none", () => {
  assert.deepEqual(parseVideoNote(`Video: ${JSON.stringify(ready)}`), ready);
  assert.equal(parseVideoNote("Wake-up: {}"), null);
  assert.equal(parseVideoNote("Video: not json"), null);
  assert.equal(parseVideoNote('Video: {"status":"pending","cost_usd":null}'), null);
  assert.equal(parseVideoNote('Video: {"status":"ready"}'), null);
  assert.equal(parseVideoNote("Video: null"), null);
});

test("the transcript row says where a video is and what it cost, why it failed, or that a video woke the agent", () => {
  assert.equal(videoNoteTitle(parseVideoNote(`Video: ${JSON.stringify(ready)}`)), "Woken by its video · /home/a_1/videos/vid_1.mp4 · $3.20");
  assert.equal(videoNoteTitle({ status: "ready", cost_usd: null }), "Woken by its video · ready");
  assert.equal(videoNoteTitle({ status: "failed", error: "blocked by moderation", cost_usd: null }), "Woken by its video · failed: blocked by moderation");
  assert.equal(videoNoteTitle({ status: "failed", cost_usd: null }), "Woken by its video · failed: no reason given");
  assert.equal(videoNoteTitle(null), "Woken by its video");
});
