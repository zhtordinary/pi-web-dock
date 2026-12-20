import assert from "node:assert/strict";
import test from "node:test";

import {
  enqueueExtensionUiRequest,
  isBlockingExtensionUiRequest,
  removeExtensionUiRequest,
  retainExtensionUiRequests,
} from "./extension-ui-queue.ts";

const confirm = (id) => ({ type: "extension_ui_request", id, method: "confirm", title: `Run ${id}?`, message: "Details" });
const ids = (queue) => queue.map((request) => request.id);

test("keeps concurrent standard dialogs in arrival order", () => {
  let queue = [];
  queue = enqueueExtensionUiRequest(queue, confirm("a"));
  queue = enqueueExtensionUiRequest(queue, confirm("b"));
  queue = enqueueExtensionUiRequest(queue, confirm("c"));

  assert.deepEqual(ids(queue), ["a", "b", "c"]);
  assert.equal(enqueueExtensionUiRequest(queue, confirm("b")), queue, "replayed ids keep queue identity");
});

test("recognizes only standard blocking dialog methods", () => {
  for (const method of ["select", "confirm", "input", "editor"]) {
    assert.equal(isBlockingExtensionUiRequest({ type: "extension_ui_request", id: method, method, title: method }), true);
  }
  assert.equal(isBlockingExtensionUiRequest({ type: "extension_ui_request", id: "notice", method: "notify", message: "Done" }), false);
});

test("answering or closing one request removes only that id", () => {
  const queue = [confirm("a"), confirm("b"), confirm("c")];

  assert.deepEqual(ids(removeExtensionUiRequest(queue, "a")), ["b", "c"]);
  assert.deepEqual(ids(removeExtensionUiRequest(queue, "c")), ["a", "b"]);
  assert.equal(removeExtensionUiRequest(queue, "missing"), queue);
  assert.deepEqual(ids(queue), ["a", "b", "c"], "the previous queue is not mutated");
});

test("a reconnect keeps only authoritative pending requests", () => {
  const queue = [confirm("a"), confirm("b"), confirm("c")];
  const reconciled = retainExtensionUiRequests(queue, new Set(["b", "c", "new"]));

  assert.deepEqual(ids(reconciled), ["b", "c"]);
  assert.equal(retainExtensionUiRequests(reconciled, new Set(["b", "c"])), reconciled);
  assert.deepEqual(retainExtensionUiRequests(queue, new Set()), []);
});
