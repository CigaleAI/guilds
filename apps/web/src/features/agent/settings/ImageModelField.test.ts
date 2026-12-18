import assert from "node:assert/strict";
import { test } from "node:test";
import { imageModelHint, imageModelOptions, NO_IMAGE_MODEL } from "./ImageModelField";

const banana = { id: "openrouter/google/banana", label: "Banana" };
const flux = { id: "openrouter/bfl/flux", label: "Flux" };

test("the picker offers no image model first, then the models listed", () => {
  assert.deepEqual(imageModelOptions([banana, flux], ""), [
    { value: NO_IMAGE_MODEL, label: "No image model" },
    { value: banana.id, label: "Banana" },
    { value: flux.id, label: "Flux" },
  ]);
});

test("a model the agent is on stays offered by its id when the listing lacks it or has not loaded", () => {
  assert.deepEqual(
    imageModelOptions([flux], banana.id).map((option) => option.value),
    [NO_IMAGE_MODEL, banana.id, flux.id],
  );
  assert.deepEqual(imageModelOptions(undefined, banana.id), [
    { value: NO_IMAGE_MODEL, label: "No image model" },
    { value: banana.id, label: banana.id },
  ]);
  assert.equal(imageModelOptions([banana], banana.id).length, 2, "a listed model is offered once");
});

test("the hint says what the model is for, that no provider lists one, or that the listing failed", () => {
  assert.match(imageModelHint([banana], false), /image_generate tool makes images with/);
  assert.match(imageModelHint(undefined, false), /image_generate tool makes images with/);
  assert.equal(imageModelHint([], false), "Connect OpenRouter on Model keys to pick an image model.");
  assert.match(imageModelHint(undefined, true), /could not be loaded/);
});
