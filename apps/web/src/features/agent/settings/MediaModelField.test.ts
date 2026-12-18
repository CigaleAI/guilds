import assert from "node:assert/strict";
import { test } from "node:test";
import { mediaModelHint, mediaModelOptions, NO_MEDIA_MODEL } from "./MediaModelField";

const banana = { id: "openrouter/google/banana", label: "Banana" };
const flux = { id: "openrouter/bfl/flux", label: "Flux" };

test("the picker offers no model of its kind first, then the models listed", () => {
  assert.deepEqual(mediaModelOptions("image", [banana, flux], ""), [
    { value: NO_MEDIA_MODEL, label: "No image model" },
    { value: banana.id, label: "Banana" },
    { value: flux.id, label: "Flux" },
  ]);
  assert.deepEqual(mediaModelOptions("video", [], ""), [{ value: NO_MEDIA_MODEL, label: "No video model" }]);
});

test("a model the agent is on stays offered by its id when the listing lacks it or has not loaded", () => {
  assert.deepEqual(
    mediaModelOptions("image", [flux], banana.id).map((option) => option.value),
    [NO_MEDIA_MODEL, banana.id, flux.id],
  );
  assert.deepEqual(mediaModelOptions("image", undefined, banana.id), [
    { value: NO_MEDIA_MODEL, label: "No image model" },
    { value: banana.id, label: banana.id },
  ]);
  assert.equal(mediaModelOptions("image", [banana], banana.id).length, 2, "a listed model is offered once");
});

test("the hint says what the model is for, that no provider lists one, or that the listing failed", () => {
  assert.match(mediaModelHint("image", [banana], false), /image_generate tool makes images with/);
  assert.match(mediaModelHint("image", undefined, false), /image_generate tool makes images with/);
  assert.match(mediaModelHint("video", [banana], false), /video_generate tool makes videos with/);
  assert.equal(mediaModelHint("image", [], false), "Connect OpenRouter on Model keys to pick an image model.");
  assert.equal(mediaModelHint("video", [], false), "Connect OpenRouter on Model keys to pick a video model.");
  assert.match(mediaModelHint("video", undefined, true), /The video models could not be loaded/);
});
