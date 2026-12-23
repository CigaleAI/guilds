import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ModelCompletion, generationLive } from "../../src/generation/completion.js";
import { tempDir } from "../helpers/env.js";
import { test } from "node:test";
import {
  AttachmentError,
  AttachmentService,
  IMAGE_INPUT_TOKENS,
  MAX_ATTACHMENT_BYTES,
  attachmentImageCount,
  countRunInputTokens,
  hydrateMessages,
  sanitizeFilename,
  sniffImage,
} from "../../src/attachments/index.js";
import type { NewAttachment } from "../../src/db/attachments.js";
import { MemoryBlobStore, type BlobStore } from "../../src/lib/blob-store.js";
import { countInputTokens } from "../../src/llm/tokens.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from("GIF89a");
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x0c, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP"),
  Buffer.from("XXXX"),
]);

test("sniffImage accepts JPEG PNG GIF WebP and refuses SVG", () => {
  assert.equal(sniffImage(JPEG).mime, "image/jpeg");
  assert.equal(sniffImage(PNG).mime, "image/png");
  assert.equal(sniffImage(GIF).mime, "image/gif");
  assert.equal(sniffImage(WEBP).mime, "image/webp");
  assert.throws(
    () => sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")),
    (error: unknown) => error instanceof AttachmentError && error.status === 422,
  );
  assert.throws(
    () => sniffImage(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0xff)),
    (error: unknown) => error instanceof AttachmentError && /10 MiB/.test((error as Error).message),
  );
});

test("sanitizeFilename strips paths and control characters", () => {
  assert.equal(sanitizeFilename("  ../etc/passwd.png  "), "passwd.png");
  assert.equal(sanitizeFilename(""), "image");
  assert.equal(sanitizeFilename(".."), "image");
});

test("hydrateMessages turns stored refs into image_url parts without writing bytes into payload", async () => {
  const store = new MemoryBlobStore();
  await store.put("org_1/att_1", PNG, "image/png");
  const rows = [
    {
      payload: { role: "user" as const, content: "look" },
      metadata: {
        attachments: [{ id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" as const }],
      },
    },
  ];
  const [message] = await hydrateMessages(rows, store, "org_1");
  const content = message?.content as Array<Record<string, unknown>>;
  assert.equal(content[0]?.type, "text");
  assert.equal(content[0]?.text, "look");
  assert.equal(content[1]?.type, "image_url");
  const url = (content[1]?.image_url as { url: string }).url;
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(JSON.stringify(rows[0]?.payload), JSON.stringify({ role: "user", content: "look" }));
});

test("hydrateMessages signs each image's URL, and inlines the image when the store signs none", async () => {
  const store: BlobStore = {
    async put() {},
    async get() {
      return PNG;
    },
    async delete() {},
    async signedReadUrl() {
      return "https://signed.example/shot.png";
    },
  };
  const rows = [
    {
      payload: { role: "user" as const, content: "look" },
      metadata: {
        attachments: [{ id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" as const }],
      },
    },
  ];
  const [signed] = await hydrateMessages(rows, store, "org_1");
  const signedUrl = ((signed?.content as Array<Record<string, unknown>>)[1]?.image_url as { url: string })
    .url;
  assert.equal(signedUrl, "https://signed.example/shot.png");
  const [inline] = await hydrateMessages(rows, { ...store, signedReadUrl: async () => null }, "org_1");
  const inlineUrl = ((inline?.content as Array<Record<string, unknown>>)[1]?.image_url as { url: string })
    .url;
  assert.match(inlineUrl, /^data:image\/png;base64,/);
});

test("countRunInputTokens adds a flat image cost and does not encode a data URL", async () => {
  const rows = [
    {
      payload: { role: "user" as const, content: "look" },
      metadata: {
        attachments: [{ id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" as const }],
      },
    },
  ];
  const textOnly = await countInputTokens("deepinfra/zai-org/GLM-5.3-Flash", [
    { role: "user", content: "look" },
  ]);
  const counted = await countRunInputTokens(
    "deepinfra/zai-org/GLM-5.3-Flash",
    rows,
    null,
    countInputTokens,
  );
  assert.equal(counted, textOnly + IMAGE_INPUT_TOKENS);
  assert.equal(attachmentImageCount(rows), 1);
});

test("AttachmentService uploads and resolves only for models that accept images", async () => {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    async insertAttachment(row: NewAttachment, now: Date) {
      const stored = {
        id: row.id,
        org_id: row.orgId,
        uploaded_by: row.uploadedBy,
        filename: row.filename,
        mime: row.mime,
        bytes: row.bytes,
        sha256: row.sha256,
        kind: row.kind,
        created_at: now.toISOString(),
      };
      rows.set(row.id, stored);
      return stored;
    },
    async getAttachment(id: string) {
      return rows.get(id) ?? null;
    },
    async listAttachmentsByIds(orgId: string, ids: string[]) {
      return ids
        .map((id) => rows.get(id))
        .filter((row): row is Record<string, unknown> => Boolean(row && row.org_id === orgId));
    },
  };
  const service = new AttachmentService(db as never, new MemoryBlobStore());
  const uploaded = await service.upload({
    orgId: "org_1",
    userId: "user_1",
    filename: "shot.png",
    bytes: PNG,
  });
  assert.equal(uploaded.mime, "image/png");
  const refs = await service.resolveForModel("org_1", "deepinfra/zai-org/GLM-5.3-Flash", [uploaded.id]);
  assert.deepEqual(refs, [
    { id: uploaded.id, filename: "shot.png", mime: "image/png", kind: "image" },
  ]);
  await assert.rejects(
    () => service.resolveForModel("org_1", "deepinfra/Qwen/Qwen3.8-2.4T-A95B", [uploaded.id]),
    (error: unknown) =>
      error instanceof AttachmentError && /does not accept attachments/.test(error.message),
  );
  assert.deepEqual(await service.resolveUploads("org_1", [uploaded.id]), refs, "uploads resolve without a model");
  await assert.rejects(
    () => service.resolveUploads("org_1", [uploaded.id, uploaded.id]),
    (error: unknown) => error instanceof AttachmentError && /must not repeat/.test(error.message),
  );
  await assert.rejects(
    () => service.resolveUploads("org_2", [uploaded.id]),
    (error: unknown) => error instanceof AttachmentError && error.status === 404,
  );
});

test("an agent on a key reads where each attached image is in its home, and the image is written there", async () => {
  const stored = new Map<string, Record<string, unknown>>();
  const db = {
    async insertAttachment(row: { id: string; orgId: string; filename: string; mime: string; bytes: number; sha256: string; uploadedBy: string }) {
      const made = { id: row.id, org_id: row.orgId, uploaded_by: row.uploadedBy, filename: row.filename, mime: row.mime, bytes: row.bytes, sha256: row.sha256, created_at: new Date() };
      stored.set(row.id, made);
      return made;
    },
    async getAttachment(id: string) {
      return stored.get(id) ?? null;
    },
  };
  const service = new AttachmentService(db as never, new MemoryBlobStore());
  const uploaded = await service.upload({ orgId: "org_1", userId: "user_1", filename: "shot.png", bytes: PNG });
  const ref = { id: uploaded.id, filename: "shot.png", mime: "image/png", kind: "image" as const };
  const rows = [
    { run_id: "r_1", seq: 0, payload: { role: "system", content: "sys" }, metadata: {} },
    { run_id: "r_1", seq: 1, payload: { role: "user", content: "make it blue" }, metadata: { generation: 1, attachments: [ref] } },
  ];
  const completion = new ModelCompletion({
    db: { listMessages: async () => rows },
    generations: { cancelEvent: () => null },
    attachments: service,
  } as never);
  const agent = { id: "a_1", org_id: "org_1", machine_id: "mach_1", machine_slot: 0, instance_id: "a_1", config: {} };
  const turn = { runId: "r_1", generation: 1, log: { run_id: "r_1" } };
  const countInputTokens = generationLive.countInputTokens;
  generationLive.countInputTokens = async () => 1;
  try {
    const home = tempDir("guilds-attachment-home-");
    assert.equal(await completion.placeRunAttachments(turn, agent as never, home), null);
    const homePath = `.runs/r_1/attachments/${uploaded.id}/shot.png`;
    assert.deepEqual(readFileSync(path.join(home, homePath)), PNG);

    const history = await completion.modelHistory(turn, agent as never, { model: "m", keep_tool_result_generations: 2, max_input_tokens: 1000 } as never, []);
    const line = `make it blue\nAttached image: /home/a_1/${homePath}`;
    assert.equal(history.rows[1]?.payload.content, line, "the path counts in the run's input");
    const parts = history.payloads[1]?.content as Array<{ type: string; text?: string }>;
    assert.deepEqual(parts.map((part) => part.type), ["text", "image_url"]);
    assert.equal(parts[0]?.text, line);
    assert.equal(rows[1]?.payload.content, "make it blue", "the stored message keeps its own text");

    writeFileSync(path.join(home, ".runs/r_1/attachments", "made-by-the-agent.png"), PNG);
    assert.equal(await completion.removeRunAttachments(turn, agent as never, home), null);
    assert.ok(!existsSync(path.join(home, homePath)), "the image leaves the home when the generation ends");
    assert.ok(existsSync(path.join(home, ".runs/r_1/attachments", "made-by-the-agent.png")), "the agent's own files stay");
    assert.equal(await completion.removeRunAttachments(turn, agent as never, home), null, "an image already gone is left");
    assert.equal(await completion.placeRunAttachments(turn, agent as never, home), null);
    assert.deepEqual(readFileSync(path.join(home, homePath)), PNG, "the run's next generation has it again");
  } finally {
    generationLive.countInputTokens = countInputTokens;
  }
});
