import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { attemptFileDownload, attemptLinkedFileDownload } from "./download";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  Reflect.deleteProperty(globalThis, "document");
  mock.timers.reset();
});

test("a file the server sends is saved under its name", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = async () => new Response("bytes", { status: 200 });
  const clicked: string[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => {
        const anchor = { href: "", download: "", click: () => clicked.push(anchor.download) };
        return anchor;
      },
    },
  });
  assert.deepEqual(await attemptFileDownload("f_1", "report.pdf"), { kind: "saved" });
  assert.deepEqual(clicked, ["report.pdf"]);
});

test("a download the server refuses fails with the server's reason", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ detail: "No such file" }), { status: 404 });
  assert.deepEqual(await attemptFileDownload("f_1", "report.pdf"), {
    kind: "failed",
    reason: "No such file",
  });
});

test("a download that cannot reach the server fails with the network's reason", async () => {
  globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
  assert.deepEqual(await attemptFileDownload("f_1", "report.pdf"), {
    kind: "failed",
    reason: "Failed to fetch",
  });
});

test("a linked file is found by its display path and saved under its name", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const asked: string[] = [];
  globalThis.fetch = async (input) => {
    asked.push(String(input));
    return String(input) === "/api/org/files"
      ? new Response(
          JSON.stringify([
            { id: "f_1", display_path: "org/o_1/files/a.pdf", name: "a.pdf" },
            { id: "f_2", display_path: "org/o_1/files/clip.mp4", name: "clip.mp4" },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      : new Response("bytes", { status: 200 });
  };
  const clicked: string[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => {
        const anchor = { href: "", download: "", click: () => clicked.push(anchor.download) };
        return anchor;
      },
    },
  });
  assert.deepEqual(await attemptLinkedFileDownload("org/o_1/files/clip.mp4"), { kind: "saved" });
  assert.deepEqual(asked, ["/api/org/files", "/api/files/f_2"]);
  assert.deepEqual(clicked, ["clip.mp4"]);
});

test("a linked file the operator does not read fails and asks for no bytes", async () => {
  const asked: string[] = [];
  globalThis.fetch = async (input) => {
    asked.push(String(input));
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  assert.deepEqual(await attemptLinkedFileDownload("org/o_1/files/gone.mp4"), {
    kind: "failed",
    reason: "No file you can read is at org/o_1/files/gone.mp4.",
  });
  assert.deepEqual(asked, ["/api/org/files"]);
});
