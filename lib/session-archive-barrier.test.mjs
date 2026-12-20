import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { ARCHIVE_BARRIER_EVENT, requestArchiveBarrier } = await createJiti(import.meta.url).import("./session-archive-barrier.ts");
const request = (overrides = {}) => ({ action: "prepare", operationId: "archive-1", sessionId: "session-1", extensions: [], errors: [], ...overrides });
const recap = [{ path: "/packages/session-recap-title/index.ts" }];
const renamedRecap = [{ path: "/packages/pi-session-recap-title/index.ts" }];
const suggester = [{ path: "/packages/pi-prompt-suggester/src/index.ts" }];

test("an absent recap participant does not delay archiving", () => {
  assert.deepEqual(requestArchiveBarrier(request()), { status: "not_present" });
  assert.equal(requestArchiveBarrier(request({ errors: [{ path: recap[0].path }] })).reason, "recap_extension_failed_to_load");
});

test("the renamed recap package still maps to the recap participant", () => {
  const bus = createEventBus();
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    event.replies.push({ participant: "session-recap-title", status: "ready" });
  });
  assert.deepEqual(requestArchiveBarrier(request({ extensions: renamedRecap, bus })), {
    participant: "session-recap-title", status: "ready",
  });
});

test("duplicate-declaration conflict diagnostics do not mask loaded participants", () => {
  const bus = createEventBus();
  const duplicateRecap = { path: "/npm/node_modules/session-recap-title/index.ts" };
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    event.replies.push({ participant: "session-recap-title", status: "ready" });
  });
  assert.deepEqual(
    requestArchiveBarrier(request({
      extensions: recap,
      errors: [{ path: duplicateRecap.path, error: 'Flag "--recap-disable" conflicts with /packages/session-recap-title/index.ts' }],
      bus,
    })),
    { participant: "session-recap-title", status: "ready" },
  );

  // When two copies of the same participant actually loaded, both must reply and busy wins.
  const twoBus = createEventBus();
  twoBus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    event.replies.push({ participant: "session-recap-title", status: "ready" });
  });
  twoBus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    event.replies.push({ participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-dup" });
  });
  assert.deepEqual(
    requestArchiveBarrier(request({
      extensions: [...recap, duplicateRecap],
      errors: [{ path: duplicateRecap.path, error: 'Flag "--recap-disable" conflicts with /packages/session-recap-title/index.ts' }],
      bus: twoBus,
    })),
    { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-dup" },
  );
});

test("the renamed Recap package keeps the archive participant contract", () => {
  const bus = createEventBus();
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => event.replies.push({ participant: "session-recap-title", status: "ready" }));
  assert.deepEqual(requestArchiveBarrier(request({ extensions: [{ path: "/packages/pi-session-recap-title/index.ts" }], bus })), {
    participant: "session-recap-title", status: "ready",
  });
});

test("a loaded old or ambiguous recap participant fails closed", () => {
  const bus = createEventBus();
  assert.equal(requestArchiveBarrier(request({ extensions: recap })).reason, "archive_barrier_unavailable");
  assert.equal(requestArchiveBarrier(request({ extensions: recap, bus })).reason, "archive_barrier_incompatible");
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    event.replies.push({ participant: "session-recap-title", status: "ready" }, { participant: "session-recap-title", status: "ready" });
  });
  assert.equal(requestArchiveBarrier(request({ extensions: recap, bus })).reason, "archive_barrier_incompatible");
});

test("all loaded participants must answer and unknown work takes priority", () => {
  const bus = createEventBus();
  let suggestion = { participant: "pi-prompt-suggester", status: "busy", kind: "suggester", workId: "work-2" };
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => event.replies.push({ participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }));
  assert.equal(requestArchiveBarrier(request({ extensions: [...recap, ...suggester], bus })).reason, "archive_barrier_incompatible");
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => event.replies.push(suggestion));
  assert.equal(requestArchiveBarrier(request({ extensions: [...recap, ...suggester], bus })).status, "busy");
  suggestion = { participant: "pi-prompt-suggester", status: "blocked", reason: "background_request_result_unknown" };
  assert.deepEqual(requestArchiveBarrier(request({ extensions: [...recap, ...suggester], bus })), suggestion);
  assert.equal(requestArchiveBarrier(request({ errors: [{ path: suggester[0].path }] })).reason, "suggester_extension_failed_to_load");
  assert.equal(requestArchiveBarrier(request({ extensions: [{ path: "builtin:prompt-suggester" }], bus: createEventBus() })).reason, "archive_barrier_incompatible");
});

test("the real Pi event bus observes busy work and releases the same operation synchronously", () => {
  const bus = createEventBus();
  const seen = [];
  bus.on(ARCHIVE_BARRIER_EVENT, (event) => {
    seen.push([event.version, event.action, event.operationId, event.sessionId]);
    event.replies.push(event.action === "prepare"
      ? { participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1" }
      : { participant: "session-recap-title", status: "ready" });
  });
  assert.deepEqual(requestArchiveBarrier(request({ extensions: recap, bus })), {
    participant: "session-recap-title", status: "busy", kind: "recap", workId: "work-1",
  });
  assert.equal(requestArchiveBarrier(request({ extensions: recap, bus, action: "release" })).status, "ready");
  assert.deepEqual(seen, [[1, "prepare", "archive-1", "session-1"], [1, "release", "archive-1", "session-1"]]);
});
