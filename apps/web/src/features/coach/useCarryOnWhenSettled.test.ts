import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { CoachTurn } from "./useCarryOnWhenSettled";

/** Shows the hook a turn, and says how often it has carried the coach on since it mounted. */
type ShowTurn = (turn: CoachTurn, idle?: boolean, loaded?: boolean) => Promise<number>;

/** Mounts a component that only calls the hook, runs `check`, and unmounts it. */
async function withHook(check: (show: ShowTurn) => Promise<void>): Promise<void> {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const nodeGlobals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const nodeEnv = process.env.NODE_ENV;
  let root: Root | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    process.env.NODE_ENV = "test";
    // React DOM tells browser from server when it loads.
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { useCarryOnWhenSettled } = await import("./useCarryOnWhenSettled");

    let carriedOn = 0;
    type WatcherProps = { turn: CoachTurn; idle: boolean; loaded: boolean };
    const Watcher = ({ turn, idle, loaded }: WatcherProps) => {
      const carryOn = () => {
        carriedOn += 1;
      };
      useCarryOnWhenSettled(turn, idle, carryOn, loaded);
      return null;
    };
    const mounted = createRoot(document.body.appendChild(document.createElement("div")));
    root = mounted;
    await check(async (turn, idle = true, loaded = true) => {
      await act(async () => mounted.render(createElement(Watcher, { turn, idle, loaded })));
      return carriedOn;
    });
    await act(async () => mounted.unmount());
    root = null;
  } finally {
    root?.unmount();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  }
}

const waiting: CoachTurn = { key: 4, open: 1, ready: false };
const settled: CoachTurn = { key: 4, open: 0, ready: true };

test("the coach is carried on once when the last open request is decided", () =>
  withHook(async (show) => {
    assert.equal(await show({ key: 4, open: 2, ready: false }), 0);
    assert.equal(await show(waiting), 0);
    assert.equal(await show(settled), 1);
    assert.equal(await show({ ...settled }), 1);
    assert.equal(await show(settled, false), 1);
    assert.equal(await show(settled), 1);
  }));

test("a turn already settled when the page opened is not carried on by itself", () =>
  withHook(async (show) => {
    assert.equal(await show(settled), 0);
    assert.equal(await show({ ...settled }), 0);
  }));

test("a turn whose write is being sent is carried on once the write ends", () =>
  withHook(async (show) => {
    assert.equal(await show(waiting), 0);
    assert.equal(await show({ key: 4, open: 0, ready: false }), 0);
    assert.equal(await show(settled), 1);
  }));

test("a turn settled while the coach is busy is carried on once it is idle", () =>
  withHook(async (show) => {
    assert.equal(await show(waiting), 0);
    assert.equal(await show(settled, false), 0);
    assert.equal(await show(settled), 1);
  }));

test("a turn that reads open until its inputs load, then settled, is not carried on by itself", () =>
  withHook(async (show) => {
    assert.equal(await show(waiting, true, false), 0);
    assert.equal(await show(settled), 0);
    assert.equal(await show({ ...settled }), 0);
  }));

test("a turn first loaded open is carried on once when it is decided", () =>
  withHook(async (show) => {
    assert.equal(await show(waiting, true, false), 0);
    assert.equal(await show(waiting), 0);
    assert.equal(await show(settled), 1);
    assert.equal(await show({ ...settled }), 1);
  }));

test("a turn decided while its inputs are read again is carried on once they are read", () =>
  withHook(async (show) => {
    assert.equal(await show(waiting), 0);
    assert.equal(await show(settled, true, false), 0);
    assert.equal(await show(settled), 1);
    assert.equal(await show(settled, true, false), 1);
    assert.equal(await show(settled), 1);
  }));

test("a turn's inputs are loaded once each has data and none is being read", async () => {
  const { turnInputsLoaded } = await import("./useCarryOnWhenSettled");
  const read = { data: [], isFetching: false };
  assert.equal(turnInputsLoaded([read, read]), true);
  assert.equal(turnInputsLoaded([read, { data: undefined, isFetching: false }]), false);
  assert.equal(turnInputsLoaded([read, { data: [], isFetching: true }]), false);
});
