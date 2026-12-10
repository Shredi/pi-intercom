import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";

import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { InlineMessageComponent } from "../ui/inline-message.ts";
import type { Message, SessionInfo } from "../types.ts";

// Calm view: pi-foreman emits "intercom:calm-view" with { on }. These tests pin that the
// fold changes drawing only, that calm off renders as before, and that failures stay in full.

const plainTheme = { fg: (_name: string, text: string) => text, bold: (text: string) => text };
const markedTheme = { fg: (name: string, text: string) => `<${name}>${text}</${name}>`, bold: (text: string) => text };

const from: SessionInfo = {
  id: "session-12345678",
  name: "sender",
  cwd: "/tmp/project",
  model: "model",
  pid: 1,
  startedAt: 0,
  lastActivity: 0,
};

const message: Message = {
  id: "message-1",
  timestamp: 0,
  content: { text: "Alpha beta gamma. This tail only appears when the message is expanded.\nSecond line." },
};

const CALM = "intercom:calm-view";

function createPi() {
  const events = new EventEmitter();
  const messageRenderers = new Map<string, (message: any, options: { expanded: boolean }, theme: any) => any>();
  const tools: any[] = [];
  const pi = {
    events: {
      on: (channel: string, handler: (payload: unknown) => void) => {
        events.on(channel, handler);
        return () => events.off(channel, handler);
      },
      emit: (channel: string, payload: unknown) => events.emit(channel, payload),
    },
    on: () => undefined,
    registerMessageRenderer: (type: string, renderer: any) => { messageRenderers.set(type, renderer); },
    registerTool: (tool: any) => { tools.push(tool); },
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    getActiveTools: () => [],
    setActiveTools: () => undefined,
    getSessionName: () => "calm-test",
    setSessionName: () => undefined,
    appendEntry: () => undefined,
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
  };
  return { pi, events, messageRenderers, tools };
}

// The factory runs without any session_start: the subscription must already be live.
async function loadExtension() {
  const { default: piIntercomExtension } = await import("../index.ts");
  const harness = createPi();
  piIntercomExtension(harness.pi as never);
  return harness;
}

function messageRow(text: Message = message) {
  return {
    customType: "intercom_message",
    content: "",
    details: { from, message: text, replyCommand: "intercom reply", bodyText: undefined },
  };
}

function plainText(component: { render(width: number): string[] }, width = 200): string {
  return stripVTControlCharacters(component.render(width).map((line) => line.trimEnd()).join("\n"));
}

function mouseClick(component: any): void {
  const height = component.render(100).length;
  component.handleMouse({
    type: "click", button: "left", x: 5, y: 0, screenX: 5, screenY: 10,
    width: 100, height, shift: false, alt: false, ctrl: false, clickCount: 1,
  } satisfies TuiMouseEvent);
}

function toolContext(overrides: Record<string, unknown> = {}) {
  return { state: {}, invalidate: () => undefined, isError: false, expanded: false, ...overrides };
}

const sendArgs = { action: "send", to: "orchestrator", message: "Review the checkpoint" };

async function getTool(harness: Awaited<ReturnType<typeof loadExtension>>) {
  const tool = harness.tools.find((candidate) => candidate.name === "intercom");
  assert.ok(tool, "the intercom tool is registered");
  return tool;
}

test("calm subscription is live at factory time: an emit before any session_start is honoured", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  harness.events.emit(CALM, { on: true });
  const folded = renderer(messageRow(), { expanded: false }, plainTheme).render(200);
  assert.equal(folded.length, 1, "calm on folds one message to one line");
  harness.events.emit(CALM, { on: false });
  assert.ok(renderer(messageRow(), { expanded: false }, plainTheme).render(200).length > 1, "calm off restores the card");
});

test("calm off: the message renderer output equals the plain component at every width", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  for (const width of [0, 2, 18, 72, 200]) {
    const expected = new InlineMessageComponent(from, message, plainTheme as any, "intercom reply", undefined, true).render(width);
    assert.deepEqual(renderer(messageRow(), { expanded: false }, plainTheme).render(width), expected, `width ${width}`);
  }
});

test("calm on folds an intercom message to one dim line with sender and first line", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  harness.events.emit(CALM, { on: true });
  const lines = renderer(messageRow(), { expanded: false }, markedTheme).render(200);
  assert.deepEqual(lines, ["<dim>From sender · Alpha beta gamma. This tail only appears when the message is expanded.</dim>"]);
  const clipped = renderer(messageRow(), { expanded: false }, plainTheme).render(20);
  assert.equal(clipped.length, 1);
  assert.ok(visibleWidth(clipped[0]!) <= 20, "the folded line is clipped to the width");
});

test("calm on: a click opens the message and a second click folds it again", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  harness.events.emit(CALM, { on: true });
  const component = renderer(messageRow(), { expanded: false }, plainTheme);
  assert.equal(component.render(100).length, 1);
  mouseClick(component);
  const opened = plainText(component, 100);
  assert.match(opened, /From: sender \(\/tmp\/project\)/);
  assert.match(opened, /This tail only appears/);
  mouseClick(component);
  assert.equal(component.render(100).length, 1, "the second click folds it again");
});

test("calm on: the expanded (Ctrl+O) message renders as calm off", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  harness.events.emit(CALM, { on: false });
  const off = renderer(messageRow(), { expanded: true }, plainTheme).render(100);
  harness.events.emit(CALM, { on: true });
  assert.deepEqual(renderer(messageRow(), { expanded: true }, plainTheme).render(100), off);
});

test("calm on: the line cache follows the holder when calm turns off again", async () => {
  const harness = await loadExtension();
  const renderer = harness.messageRenderers.get("intercom_message")!;
  const component = renderer(messageRow(), { expanded: false }, plainTheme);
  harness.events.emit(CALM, { on: true });
  assert.equal(component.render(100).length, 1);
  harness.events.emit(CALM, { on: false });
  assert.deepEqual(component.render(100), renderer(messageRow(), { expanded: false }, plainTheme).render(100));
  assert.ok(component.render(100).length > 1);
});

test("calm off: send call and result rows keep their full look", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  const call = plainText(tool.renderCall(sendArgs, plainTheme, toolContext()));
  assert.match(call, /intercom send → orchestrator/);
  assert.match(call, /Review the checkpoint/);
  const result = plainText(tool.renderResult({ content: [{ type: "text", text: "Message sent to orchestrator" }], details: { delivered: true } }, { isPartial: false }, plainTheme, toolContext()));
  assert.match(result, /✓ Message sent to orchestrator/);
});

test("calm on: a successful send folds to one dim call line and an empty result", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  harness.events.emit(CALM, { on: true });
  const call = tool.renderCall(sendArgs, markedTheme, toolContext());
  assert.deepEqual(call.render(200).map((line: string) => line.trimEnd()), ["<dim>intercom send → orchestrator</dim>"]);
  const result = tool.renderResult({ content: [{ type: "text", text: "Message sent to orchestrator" }], details: { delivered: true } }, { isPartial: false }, plainTheme, toolContext());
  assert.equal(plainText(result), "");
});

test("calm on: partial result keeps its working text and never sets the failed flag", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  harness.events.emit(CALM, { on: true });
  const state: Record<string, unknown> = {};
  let invalidations = 0;
  const context = toolContext({ state, invalidate: () => { invalidations += 1; } });
  assert.match(plainText(tool.renderResult({ content: [], details: {} }, { isPartial: true }, plainTheme, context)), /Intercom working/);
  await Promise.resolve();
  assert.equal("failed" in state, false);
  assert.equal(invalidations, 0);
});

test("calm on: a successful result queues no redraw", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  harness.events.emit(CALM, { on: true });
  let invalidations = 0;
  const context = toolContext({ invalidate: () => { invalidations += 1; } });
  tool.renderResult({ content: [{ type: "text", text: "Message sent" }], details: { delivered: true } }, { isPartial: false }, plainTheme, context);
  await Promise.resolve();
  assert.equal(invalidations, 0, "an unchanged failed flag must not cause a render loop");
});

test("calm on: a send failing only through delivered === false (isError false) shows a full call row after renderResult and invalidate", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  harness.events.emit(CALM, { on: true });
  const state: Record<string, unknown> = {};
  let invalidations = 0;
  const context = toolContext({ state, invalidate: () => { invalidations += 1; } });
  const failed = { content: [{ type: "text", text: "Session disconnected" }], details: { delivered: false, reason: "no session" } };

  assert.match(plainText(tool.renderCall(sendArgs, plainTheme, context)), /intercom send → orchestrator/, "before the result the call folds");
  const resultRow = tool.renderResult(failed, { isPartial: false }, plainTheme, context);
  assert.equal(invalidations, 0, "invalidation waits until the current render finishes");
  await Promise.resolve();
  assert.equal(invalidations, 1, "the failed flag changed, so one redraw is queued");

  const callOn = plainText(tool.renderCall(sendArgs, plainTheme, context));
  harness.events.emit(CALM, { on: false });
  const callOff = plainText(tool.renderCall(sendArgs, plainTheme, toolContext()));
  harness.events.emit(CALM, { on: true });
  assert.equal(callOn, callOff, "a failed send renders its call row in full");
  assert.match(callOn, /Review the checkpoint/);
  assert.match(plainText(resultRow), /✗ Session disconnected/);
});

for (const [label, result, isError] of [
  ["isError", { content: [{ type: "text", text: "Failed" }], details: {} }, true],
  ["details.error", { content: [{ type: "text", text: "Failed" }], details: { error: true } }, false],
  ["delivered === false", { content: [{ type: "text", text: "Failed" }], details: { delivered: false } }, false],
] as const) {
  test(`calm on: a failed send (${label}) renders as calm off`, async () => {
    const harness = await loadExtension();
    const tool = await getTool(harness);
    harness.events.emit(CALM, { on: true });
    const state: Record<string, unknown> = {};
    let invalidations = 0;
    const context = toolContext({ state, isError, invalidate: () => { invalidations += 1; } });
    const resultOn = plainText(tool.renderResult(result, { isPartial: false }, plainTheme, context));
    await Promise.resolve();
    const callOn = plainText(tool.renderCall(sendArgs, plainTheme, context));
    harness.events.emit(CALM, { on: false });
    const off = toolContext({ isError });
    assert.equal(callOn, plainText(tool.renderCall(sendArgs, plainTheme, off)));
    assert.equal(resultOn, plainText(tool.renderResult(result, { isPartial: false }, plainTheme, off)));
    assert.match(resultOn, /✗ Failed/);
  });
}

test("calm on: an expanded send row renders as calm off", async () => {
  const harness = await loadExtension();
  const tool = await getTool(harness);
  harness.events.emit(CALM, { on: false });
  const off = plainText(tool.renderCall(sendArgs, plainTheme, toolContext({ expanded: true })));
  const resultOff = plainText(tool.renderResult({ content: [{ type: "text", text: "Message sent" }], details: { delivered: true } }, { isPartial: false }, plainTheme, toolContext({ expanded: true })));
  harness.events.emit(CALM, { on: true });
  assert.equal(plainText(tool.renderCall(sendArgs, plainTheme, toolContext({ expanded: true }))), off);
  assert.equal(plainText(tool.renderResult({ content: [{ type: "text", text: "Message sent" }], details: { delivered: true } }, { isPartial: false }, plainTheme, toolContext({ expanded: true }))), resultOff);
});

test("calm on: a folded cross-machine message keeps the unverified label", () => {
  const remote: Message = {
    ...message,
    crossMachine: {
      type: "ssh-relay",
      version: 1,
      origin: { name: "worker", sessionId: "00000000-0000-4000-8000-000000000001", machine: "laptop" },
      trust: "ssh-asserted",
    },
  };
  const line = new InlineMessageComponent(from, remote, plainTheme as any, undefined, undefined, true, { expanded: false }, { on: true }).render(200).join("\n");
  assert.match(line, /worker@laptop · unverified cross-machine/);
});

test("calm on: a folded message that expects a reply shows the reply affordance", () => {
  const asking: Message = { ...message, expectsReply: true };
  const line = new InlineMessageComponent(from, asking, plainTheme as any, "intercom reply", undefined, true, { expanded: false }, { on: true }).render(300).join("\n");
  assert.equal(line.split("\n").length, 1);
  assert.match(line, /To reply: intercom reply/);
});
