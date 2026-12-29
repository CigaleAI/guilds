import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { ImageService } from "../../src/images/service.js";
import type { ModelCredentialsProvider, ModelUsage } from "../../src/llm/credentials.js";
import { generateImage } from "../../src/llm/images.js";
import { listMediaModels, MediaError } from "../../src/llm/media.js";
import { providerById } from "../../src/llm/providers.js";
import { invokeTool } from "../../src/toolbox/index.js";
import { CancelEvent, createToolRun } from "../../src/toolbox/types.js";
import { tempDir } from "../helpers/env.js";
import { AGENT_CONFIG, agentRow } from "../helpers/generation.js";
import { toolFixture } from "../helpers/toolbox.js";

const MODEL = "openrouter/google/gemini-nano-banana-2.1";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const OPENROUTER = providerById("openrouter");
assert.ok(OPENROUTER);

/** One request a fake provider received: its address, its key, and its body. */
type Received = { url: string; key: string; body: Record<string, unknown> | null };

/** A fetch that answers every request with `answer`, keeping what it was sent in `received`. */
function fakeFetch(answer: () => Response, received: Received[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    received.push({
      url: String(url),
      key: String(headers.Authorization ?? "").replace("Bearer ", ""),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    return answer();
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** An Images API response carrying the PNG, with what the provider says it spent. */
function imageAnswer(usage: Record<string, number> | null = { prompt_tokens: 12, completion_tokens: 4175, cost: 0.04 }): Response {
  return json({ created: 1, data: [{ b64_json: PNG.toString("base64"), media_type: "image/png" }], ...(usage ? { usage } : {}) });
}

const NEVER = new AbortController().signal;

// generateImage

test("an image is asked of the provider's Images API with the model's own id, the prompt, and the references", async () => {
  const received: Received[] = [];
  const image = await generateImage(
    { model: MODEL, prompt: "a fox", references: ["data:image/png;base64,AAAA"] },
    { apiKey: " or-key " },
    NEVER,
    fakeFetch(imageAnswer, received),
  );
  assert.deepEqual(received, [
    {
      url: "https://openrouter.ai/api/v1/images",
      key: "or-key",
      body: {
        model: "google/gemini-nano-banana-2.1",
        prompt: "a fox",
        response_format: "b64_json",
        input_references: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
      },
    },
  ]);
  assert.deepEqual(image.bytes, PNG);
  assert.equal(image.mime, "image/png");
  assert.deepEqual(image.usage, { model: MODEL, input_tokens: 12, output_tokens: 4175, cost_usd: 0.04, cost_source: "provider" });
});

test("an image asked without references sends none, at the endpoint's own address when it has one", async () => {
  const received: Received[] = [];
  await generateImage({ model: MODEL, prompt: "a fox", references: [] }, { apiKey: "k", baseURL: "https://proxy.test/v1/" }, NEVER, fakeFetch(imageAnswer, received));
  assert.equal(received[0]?.url, "https://proxy.test/v1/images");
  assert.equal("input_references" in (received[0]?.body ?? {}), false);
});

test("a response that reports no usage or no cost records zero, its cost marked unavailable", async () => {
  const silent = await generateImage({ model: MODEL, prompt: "p", references: [] }, { apiKey: "k" }, NEVER, fakeFetch(() => imageAnswer(null)));
  assert.deepEqual(silent.usage, { model: MODEL, input_tokens: 0, output_tokens: 0, cost_usd: 0, cost_source: "unavailable" });
  const unpriced = await generateImage({ model: MODEL, prompt: "p", references: [] }, { apiKey: "k" }, NEVER, fakeFetch(() => imageAnswer({ completion_tokens: 9 })));
  assert.deepEqual(unpriced.usage, { model: MODEL, input_tokens: 0, output_tokens: 9, cost_usd: 0, cost_source: "unavailable" });
});

test("a request the provider refuses throws its message, or its status alone, with the key left out", async () => {
  const request = { model: MODEL, prompt: "p", references: [] };
  await assert.rejects(
    generateImage(request, { apiKey: "or-key" }, NEVER, fakeFetch(() => json({ error: { message: "bad key or-key", code: 401 } }, 401))),
    (error: unknown) => {
      assert.ok(error instanceof MediaError);
      assert.equal(error.message, "OpenRouter refused the image (401): bad key [REDACTED:API_KEY]");
      return true;
    },
  );
  await assert.rejects(
    generateImage(request, { apiKey: "k" }, NEVER, fakeFetch(() => new Response("gateway down", { status: 502 }))),
    /^MediaError: OpenRouter refused the image \(502\)$/,
  );
});

test("a response without an image, or a provider that cannot be reached, throws an MediaError", async () => {
  const request = { model: MODEL, prompt: "p", references: [] };
  await assert.rejects(generateImage(request, { apiKey: "k" }, NEVER, fakeFetch(() => json({ data: [] }))), /OpenRouter returned no image/);
  await assert.rejects(generateImage(request, { apiKey: "k" }, NEVER, fakeFetch(() => json({ data: [{ url: "https://x" }] }))), /OpenRouter returned no image/);
  await assert.rejects(generateImage(request, { apiKey: "k" }, NEVER, fakeFetch(() => new Response("<html>"))), /OpenRouter returned no image/);
  const unreachable = (async () => {
    throw new TypeError("fetch failed for or-key");
  }) as typeof fetch;
  await assert.rejects(generateImage(request, { apiKey: "or-key" }, NEVER, unreachable), (error: unknown) => {
    assert.ok(error instanceof MediaError);
    assert.equal(error.message, "OpenRouter could not be reached for the image: fetch failed for [REDACTED:API_KEY]");
    return true;
  });
});

test("a model of a provider that generates no images, or an id without a provider, is refused before any request", async () => {
  const received: Received[] = [];
  const fetchFn = fakeFetch(imageAnswer, received);
  await assert.rejects(generateImage({ model: "openai/gpt-image-2", prompt: "p", references: [] }, { apiKey: "k" }, NEVER, fetchFn), /OpenAI does not generate images/);
  await assert.rejects(generateImage({ model: "banana", prompt: "p", references: [] }, { apiKey: "k" }, NEVER, fetchFn), /model must be \{provider\}\/\{model\}/);
  assert.deepEqual(received, []);
});

// listMediaModels

test("a provider's image models are listed by name under their stored ids, a row without an id left out", async () => {
  const received: Received[] = [];
  const listing = json({ data: [{ id: "x/zebra", name: " Zebra " }, { name: "no id" }, { id: "google/banana", name: "Banana" }, { id: "y/plain" }] });
  assert.deepEqual(await listMediaModels(OPENROUTER, "image", fakeFetch(() => listing, received)), [
    { id: "openrouter/google/banana", label: "Banana" },
    { id: "openrouter/y/plain", label: "y/plain" },
    { id: "openrouter/x/zebra", label: "Zebra" },
  ]);
  assert.deepEqual(received, [{ url: "https://openrouter.ai/api/v1/images/models", key: "", body: null }]);
});

test("a provider that generates no images lists none, and a listing that cannot be read throws an MediaError", async () => {
  const openai = providerById("openai");
  assert.ok(openai);
  const received: Received[] = [];
  assert.deepEqual(await listMediaModels(openai, "image", fakeFetch(() => json({ data: [{ id: "a" }] }), received)), []);
  assert.deepEqual(received, []);
  await assert.rejects(listMediaModels(OPENROUTER, "image", fakeFetch(() => new Response("no", { status: 503 }))), /OpenRouter did not list its image models \(503\)/);
  await assert.rejects(listMediaModels(OPENROUTER, "image", fakeFetch(() => json({ models: [] }))), /OpenRouter did not list its image models \(200\)/);
  const unreachable = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(listMediaModels(OPENROUTER, "image", unreachable), /OpenRouter could not be reached for its image models: fetch failed/);
});

// ImageService

/** An image service over a fake agent row with `imageModel`, credentials, and provider. */
function imageService(fetchFn: typeof fetch, credentials: ModelCredentialsProvider, imageModel: string | null = MODEL): ImageService {
  const agent = agentRow({ config: { ...AGENT_CONFIG, image_model: imageModel } });
  return new ImageService({ db: { getAgent: async (agentId) => (agentId === agent.id ? agent : null) }, credentials, fetch: fetchFn });
}

function connected(reported: ModelUsage[] = []): ModelCredentialsProvider {
  return {
    modelCredentials: async (orgId, provider) =>
      orgId === "org_1" && provider === "openrouter"
        ? {
            apiKey: "or-key",
            onUsage: async (usage) => {
              reported.push(usage);
            },
          }
        : null,
  };
}

const RUN = createToolRun({ run_id: "r_1", agent_id: "a_1", instance_id: primaryInstanceId("a_1"), guild_id: "guild_1", sandbox: null, secrets: {} });

test("the image service makes the image on the agent's image model with its organisation's key, and reports what it spent", async () => {
  const received: Received[] = [];
  const reported: ModelUsage[] = [];
  const image = await imageService(fakeFetch(imageAnswer, received), connected(reported)).generate(RUN, "a fox", []);
  assert.deepEqual(image.bytes, PNG);
  assert.equal(received[0]?.key, "or-key");
  assert.equal(received[0]?.body?.model, "google/gemini-nano-banana-2.1");
  assert.deepEqual(reported, [
    { run_id: "r_1", model: MODEL, usage: { input_tokens: 12, output_tokens: 4175, cache_read_tokens: 0 }, cost_usd: 0.04, cost_source: "provider" },
  ]);
});

test("the image service refuses without an image model, an agent, or a connected provider, before any request", async () => {
  const received: Received[] = [];
  const fetchFn = fakeFetch(imageAnswer, received);
  await assert.rejects(imageService(fetchFn, connected(), null).generate(RUN, "p", []), /needs an image model in the agent's settings/);
  await assert.rejects(imageService(fetchFn, connected()).generate({ ...RUN, agent_id: "a_gone" }, "p", []), /needs an image model in the agent's settings/);
  await assert.rejects(imageService(fetchFn, { modelCredentials: async () => null }).generate(RUN, "p", []), /connect a OpenRouter key on Model keys/);
  assert.deepEqual(received, []);
});

test("the image service stops the call when the run is cancelled", async () => {
  const cancel = new CancelEvent();
  const waiting = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    })) as typeof fetch;
  const running = imageService(waiting, connected()).generate({ ...RUN, cancel_event: cancel }, "p", []);
  setTimeout(() => cancel.set(), 10);
  await assert.rejects(running, /OpenRouter could not be reached for the image: This operation was aborted/);
});

// image_generate

/** A run's tools over an agent home, with an image service answering from `fetchFn`. */
function imageFixture(fetchFn: typeof fetch) {
  const workspace = path.join(tempDir("guilds-images-"), "a_1");
  mkdirSync(workspace, { recursive: true });
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "guild_1",
    sandbox: null,
    secrets: {},
    workspace_dir: workspace,
    images: imageService(fetchFn, connected()),
  });
  const call = (args: Record<string, unknown>, id = "call:1") =>
    invokeTool(ctx.services, ctx.run, ctx.hooks, { id, type: "function", function: { name: "image_generate", arguments: JSON.stringify(args) } });
  return { workspace, call };
}

test("image_generate lands the image in the agent's home and answers its path, never its bytes, recording what it spent", async () => {
  const { workspace, call } = imageFixture(fakeFetch(imageAnswer));
  const [message, metadata] = await call({ prompt: " a fox " });
  assert.deepEqual(JSON.parse(String(message.content)), { home_path: "/home/a_1/images/call_1.png", mime: "image/png", bytes: PNG.length });
  assert.deepEqual(readFileSync(path.join(workspace, "images", "call_1.png")), PNG);
  assert.equal(metadata.error, null);
  assert.deepEqual(metadata.image_usage, { model: MODEL, input_tokens: 12, output_tokens: 4175, cost_usd: 0.04, cost_source: "provider" });

  const [named] = await call({ prompt: "a fox", home_path: "out/fox.png" });
  assert.equal(JSON.parse(String(named.content)).home_path, "/home/a_1/out/fox.png");
  assert.deepEqual(readFileSync(path.join(workspace, "out", "fox.png")), PNG);
});

test("image_generate names an image of a media type it has no extension for with .img", async () => {
  const answer = () => json({ data: [{ b64_json: PNG.toString("base64"), media_type: "image/avif" }] });
  const { call } = imageFixture(fakeFetch(answer));
  const [message] = await call({ prompt: "a fox" });
  assert.equal(JSON.parse(String(message.content)).home_path, "/home/a_1/images/call_1.img");
});

test("image_generate sends the references of the agent's home as data URLs, and refuses one that is not an image", async () => {
  const received: Received[] = [];
  const { workspace, call } = imageFixture(fakeFetch(imageAnswer, received));
  writeFileSync(path.join(workspace, "fox.png"), PNG);
  writeFileSync(path.join(workspace, "notes.txt"), "plain text");
  const [message] = await call({ prompt: "make it red", references: ["fox.png"] });
  assert.equal(JSON.parse(String(message.content)).mime, "image/png");
  assert.deepEqual(received[0]?.body?.input_references, [
    { type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } },
  ]);

  const [refused, refusedMetadata] = await call({ prompt: "make it red", references: ["notes.txt"] });
  assert.match(String(refused.content), /ERROR: file must be a JPEG, PNG, GIF, or WebP image/);
  assert.equal(refusedMetadata.image_usage, undefined);
  const [outside] = await call({ prompt: "make it red", references: ["../elsewhere.png"] });
  assert.match(String(outside.content), /ERROR: .*under \/home\/a_1/);
  assert.equal(received.length, 1, "a refused reference asks the provider for nothing");
});

test("image_generate keeps what the call spent when the image cannot be written where the agent named", async () => {
  const { call } = imageFixture(fakeFetch(imageAnswer));
  const [message, metadata] = await call({ prompt: "a fox", home_path: "../escape.png" });
  assert.match(String(message.content), /ERROR: .*under \/home\/a_1/);
  assert.equal(metadata.image_usage?.cost_usd, 0.04);
});

test("image_generate refuses an empty prompt, a run without an image service, and answers the provider's refusal", async () => {
  const received: Received[] = [];
  const { call } = imageFixture(fakeFetch(() => json({ error: { message: "prompt blocked" } }, 400), received));
  const [blank] = await call({ prompt: "  " });
  assert.match(String(blank.content), /ERROR: prompt must be a non-empty string/);
  assert.deepEqual(received, []);
  const [refused, metadata] = await call({ prompt: "a fox" });
  assert.equal(refused.content, "ERROR: OpenRouter refused the image (400): prompt blocked");
  assert.equal(metadata.image_usage, undefined);

  const bare = toolFixture({ run_id: "r_1", agent_id: "a_1", guild_id: "guild_1", sandbox: null, secrets: {} });
  const [unavailable] = await invokeTool(bare.services, bare.run, bare.hooks, {
    id: "c",
    type: "function",
    function: { name: "image_generate", arguments: JSON.stringify({ prompt: "a fox" }) },
  });
  assert.match(String(unavailable.content), /ERROR: image generation is not available on this server/);
});
