import assert from "node:assert/strict";
import { test } from "node:test";
import { withCoachPage, type CoachPage, type CoachServer } from "./coachFixtures";

const path = "/api/builder/sessions/s_1/messages";
const queryKey = ["builder", "s_1", "messages"];

/** Mounts a view that reads one conversation, and says whether it was read since the view mounted. */
function withRead(
  check: (page: CoachPage, server: CoachServer, read: () => boolean) => Promise<void>,
): Promise<void> {
  const server: CoachServer = { replies: { [path]: () => Response.json([]) }, held: new Set() };
  const shown = { read: false };
  const loadView = async () => {
    const { useBuilderMessages } = await import("../../api/queries/builder");
    const { useReadSinceMount } = await import("./useReadSinceMount");
    return () => {
      useBuilderMessages("s_1", false);
      shown.read = useReadSinceMount(queryKey);
      return null;
    };
  };
  return withCoachPage(server, loadView, (page) => check(page, server, () => shown.read));
}

test("a query is read once its read succeeds, and not while it is read again", () =>
  withRead(async (page, server, read) => {
    assert.equal(read(), true);
    server.held.add(path);
    await page.settle(() => void page.client.invalidateQueries());
    assert.equal(read(), false);
    await page.settle(() => server.held.delete(path));
    assert.equal(read(), true);
  }));

test("fresh cached data is read again when the view opens", () =>
  withRead(async (page, server, read) => {
    await page.reopen(() => server.held.add(path));
    assert.equal(read(), false);
    await page.settle(() => server.held.delete(path));
    assert.equal(read(), true);
  }));

test("a write to the cache after a failed read is not a read", () =>
  withRead(async (page, server, read) => {
    await page.reopen(() => {
      server.replies[path] = () => Response.json({}, { status: 500 });
    });
    assert.equal(read(), false);
    await page.settle(() => page.client.setQueryData(queryKey, []));
    assert.equal(read(), false);
  }));

test("a read started before the view opened does not count, and the next one does", () =>
  withRead(async (page, server, read) => {
    server.held.add(path);
    await page.settle(() => void page.client.invalidateQueries());
    await page.reopen(() => {});
    await page.settle(() => server.held.delete(path));
    assert.equal(read(), false);
    await page.settle(() => page.client.invalidateQueries());
    assert.equal(read(), true);
  }));
