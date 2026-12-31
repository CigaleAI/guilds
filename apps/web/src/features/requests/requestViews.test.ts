import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "../../api/client";
import type { GuildOperator } from "../../api/types/guilds";
import { inboxRequest, openRequest } from "./testRequests";

// The design system's components are compiled here, outside Vite, with the classic JSX transform,
// so they reach React as a global.
Object.defineProperty(globalThis, "React", { value: React, configurable: true });

const { createElement } = React;
const { AnswerField, answerFailure } = await import("./AnswerField");
const { ClearedQuestion } = await import("./ClearedQuestion");
const { RequestBanner } = await import("./RequestBanner");
const { RequestControls } = await import("./RequestControls");
const { RequestStatus } = await import("./RequestStatus");

const operators: GuildOperator[] = [
  { user_id: "u1", name: "Ada", role: "admin" },
  { user_id: "u2", name: "Grace", role: "operator" },
];

function markupOf(element: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}

const ignore = () => undefined;

test("the banner shows nothing while no request waits for the viewer", () => {
  assert.equal(markupOf(createElement(RequestBanner, { requests: [], onOpen: ignore })), "");
});

test("with one request the banner names the agent and previews the question on one line", () => {
  const markup = markupOf(
    createElement(RequestBanner, {
      requests: [inboxRequest("r1", { question: "Which source?\nThe filing or the call?" })],
      onOpen: ignore,
    }),
  );
  assert.match(markup, /aria-label="Requests awaiting your answer"/);
  assert.match(markup, />Awaiting your answer</);
  assert.match(markup, />scout</);
  assert.match(markup, /Which source\? The filing or the call\?/);
  assert.doesNotMatch(markup, /Next request/);
});

test("with several requests the banner starts at the oldest, with its position and Next request", () => {
  const markup = markupOf(
    createElement(RequestBanner, {
      requests: [
        inboxRequest("r1", { question: "The oldest question" }),
        inboxRequest("r2", { question: "A newer question" }),
        inboxRequest("r3"),
      ],
      onOpen: ignore,
    }),
  );
  assert.match(markup, />3 awaiting your answer</);
  assert.match(markup, /The oldest question/);
  assert.doesNotMatch(markup, /A newer question/);
  assert.match(markup, />1\/3</);
  assert.match(markup, /aria-label="Next request"/);
});

test("the operator asked sees Awaiting your answer with Answer, and anyone else who is awaited", () => {
  const mine = markupOf(
    createElement(RequestStatus, { request: openRequest("r1"), viewerId: "u1", onAnswer: ignore }),
  );
  assert.match(mine, />Awaiting your answer</);
  assert.match(mine, />Answer</);
  const theirs = markupOf(
    createElement(RequestStatus, { request: openRequest("r1"), viewerId: "u2", onAnswer: ignore }),
  );
  assert.match(theirs, />Awaiting Ada</);
  assert.doesNotMatch(theirs, />Answer</);
});

test("a request whose recipient left the roster needs assignment, and nobody answers it", () => {
  const markup = markupOf(
    createElement(RequestStatus, {
      request: openRequest("r1", { needs_assignment: true }),
      viewerId: "u1",
      onAnswer: ignore,
    }),
  );
  assert.match(markup, />Needs assignment</);
  assert.doesNotMatch(markup, />Answer</);
});

test("an answered request names who answered and when, with a link to an answer the chat holds", () => {
  const answered = openRequest("r1", {
    state: "answered",
    answer: "The filing",
    answer_seq: 9,
    closed_by_user_id: "u1",
    closed_by_name: "Ada",
    closed_at: "2026-01-01T11:00:00.000Z",
  });
  const linked = markupOf(
    createElement(RequestStatus, { request: answered, viewerId: "u2", onShowAnswer: ignore }),
  );
  assert.match(linked, />Answered by Ada</);
  assert.match(linked, /<time[^>]*dateTime="2026-01-01T11:00:00.000Z"/i);
  assert.match(linked, />View answer</);
  const unlinked = markupOf(createElement(RequestStatus, { request: answered, viewerId: "u2" }));
  assert.doesNotMatch(unlinked, />View answer</);
});

test("a withdrawn request says so and offers nothing", () => {
  const markup = markupOf(
    createElement(RequestStatus, {
      request: openRequest("r1", { state: "withdrawn", closed_by_name: "Grace" }),
      viewerId: "u1",
      manageWith: operators,
      onAnswer: ignore,
    }),
  );
  assert.match(markup, />Withdrawn by Grace</);
  assert.doesNotMatch(markup, />Answer</);
  assert.doesNotMatch(markup, /Manage request/);
});

test("a guild admin manages an open request from its question, and others do not", () => {
  const request = openRequest("r1");
  const admin = markupOf(
    createElement(RequestStatus, { request, viewerId: "u1", manageWith: operators }),
  );
  assert.match(admin, /aria-label="Manage request"/);
  const other = markupOf(createElement(RequestStatus, { request, viewerId: "u2" }));
  assert.doesNotMatch(other, /Manage request/);
});

test("the answer field says who reads the answer, and sends nothing while it is blank", () => {
  const markup = markupOf(
    createElement(AnswerField, { request: openRequest("r1"), onClose: ignore }),
  );
  assert.match(markup, /aria-label="Your answer"/);
  assert.match(markup, />Visible to the guild</);
  assert.match(markup, />Cancel</);
  assert.match(markup, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>Send answer</);
});

test("an answer that arrives after the request was settled keeps its text and says why", () => {
  assert.equal(
    answerFailure(new ApiError(409, "request is not open")),
    "This request was settled before your answer arrived. Your text is kept.",
  );
  assert.equal(
    answerFailure(new ApiError(503, "generation is unavailable")),
    "Couldn't send the answer: generation is unavailable",
  );
});

test("a request's controls open the answer field of the operator asked, in place of Answer", () => {
  const controls = (viewerId: string) =>
    markupOf(
      createElement(RequestControls, {
        request: openRequest("r1"),
        viewerId,
        manageWith: undefined,
        answer: { requestId: "r1", focusRequest: 0 },
        onAnswer: ignore,
        onCloseAnswer: ignore,
        chatSeqs: new Map(),
        onJumpToSeq: ignore,
      }),
    );
  assert.match(controls("u1"), />Send answer</);
  assert.doesNotMatch(controls("u1"), />Answer</);
  assert.doesNotMatch(controls("u2"), />Send answer</, "another viewer has no field to open");
});

test("a request's controls link to its answer only while the chat holds the answer's message", () => {
  const answered = openRequest("r1", { state: "answered", answer_seq: 9, closed_by_name: "Ada" });
  const controls = (chatSeqs: Map<number, unknown>) =>
    markupOf(
      createElement(RequestControls, {
        request: answered,
        viewerId: "u1",
        manageWith: undefined,
        answer: null,
        onAnswer: ignore,
        onCloseAnswer: ignore,
        chatSeqs,
        onJumpToSeq: ignore,
      }),
    );
  assert.match(controls(new Map([[9, true]])), />View answer</);
  assert.doesNotMatch(controls(new Map()), />View answer</);
});

test("a question the chat no longer holds is shown from its saved text, lit when the operator is brought to it", () => {
  const request = openRequest("r1", { question_in_chat: false, question: "Which source?" });
  const markup = markupOf(
    createElement(ClearedQuestion, { request, lit: true }, "controls"),
  );
  assert.match(markup, /data-request="r1"/);
  assert.match(markup, /asked before the chat was cleared/);
  assert.match(markup, /Which source\?/);
  assert.match(markup, /ring-signal/);
  assert.doesNotMatch(
    markupOf(createElement(ClearedQuestion, { request, lit: false }, "controls")),
    /ring-signal/,
  );
});
