import assert from "node:assert/strict";
import { test } from "node:test";
import { identityPresetOf } from "@guildsrun/ui";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import { avatarColorError, randomAvatarColor } from "./AvatarPicker";

test("only # and six hex digits is a colour", () => {
  const cases: [color: string, valid: boolean][] = [
    ["#1fafd1", true],
    [" #A0B1C2 ", true],
    ["", false],
    ["1fafd1", false],
    ["#1fa", false],
    ["#1fafdz", false],
  ];
  for (const [color, valid] of cases) {
    assert.equal(avatarColorError(color) === undefined, valid, color);
  }
});

test("a random colour is a hex outside the palette and differs from the current one", () => {
  for (let index = 0; index < 200; index += 1) {
    const color = randomAvatarColor("#1fafd1");
    assert.match(color, /^#[0-9a-f]{6}$/);
    assert.equal(identityPresetOf(color), undefined);
    assert.notEqual(color, "#1fafd1");
  }
});

test("the picker randomises, types, and picks colours while keeping the mascot", async () => {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    getComputedStyle: window.getComputedStyle.bind(window),
    HTMLFormElement: window.HTMLFormElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  let root: Root | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    const React = await import("react");
    const { act, createElement, useState } = React;
    // The design system's components are compiled here, outside Vite, with the classic JSX
    // transform, so they reach React as a global.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { AvatarPicker } = await import("./AvatarPicker");

    const looks: { shape: string; color: string }[] = [];
    function Harness() {
      const [look, setLook] = useState({ shape: "critters:seed1", color: "#1fafd1" });
      return createElement(AvatarPicker, {
        name: "scout",
        ...look,
        onChange: (next: { shape: string; color: string }) => {
          looks.push(next);
          setLook(next);
        },
      });
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const mounted = createRoot(container);
    root = mounted;
    await act(async () => mounted.render(createElement(Harness)));

    const buttonNamed = (text: string) => {
      const button = [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.includes(text),
      );
      assert.ok(button, text);
      return button;
    };
    const checked = () =>
      container.querySelector('[role="radio"][data-state="checked"]')?.getAttribute("aria-label") ??
      null;
    const hexField = () => {
      const field = container.querySelector<HTMLInputElement>('input[maxlength="7"]');
      assert.ok(field);
      return field;
    };
    const mascot = () => container.querySelector("img")?.getAttribute("src") ?? "";
    const type = async (text: string) => {
      const field = hexField();
      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(field),
          "value",
        )?.set;
        setValue?.call(field, text);
        field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
      });
    };
    assert.equal(checked(), "signal");

    for (const _ of [1, 2]) {
      const before = looks.at(-1)?.color ?? "#1fafd1";
      await act(async () => buttonNamed("Random colour").click());
      const look = looks.at(-1);
      assert.equal(look?.shape, "critters:seed1", "randomising keeps the mascot");
      assert.notEqual(look?.color, before);
      assert.equal(checked(), null, "no preset is selected for a random colour");
      assert.equal(hexField().value, look?.color);
      assert.match(mascot(), new RegExp(`color=${look?.color.slice(1)}$`));
    }

    await type("#12ab");
    assert.match(container.textContent ?? "", /six hex digits/);

    await type("#12AB34");
    assert.doesNotMatch(container.textContent ?? "", /six hex digits/);
    assert.match(mascot(), /color=12ab34$/);

    await act(async () => buttonNamed("Another variant").click());
    assert.equal(looks.at(-1)?.color, "#12AB34", "another variant keeps the colour");
    assert.notEqual(looks.at(-1)?.shape, "critters:seed1");

    const moss = container.querySelector<HTMLButtonElement>('[role="radio"][aria-label="moss"]');
    assert.ok(moss);
    await act(async () => moss.click());
    assert.equal(looks.at(-1)?.color, "#7f9a5e");
    assert.equal(checked(), "moss");
  } finally {
    if (root) {
      const mounted = root;
      const { act } = await import("react");
      await act(async () => mounted.unmount());
    }
    for (const name of [...Object.keys(globals), "React"]) Reflect.deleteProperty(globalThis, name);
    await window.happyDOM.close();
  }
});
