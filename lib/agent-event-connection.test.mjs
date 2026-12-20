import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentEventConnection } = await jiti.import("./agent-event-connection.ts");

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

class FakeEventSource {
  readyState = CONNECTING;
  onmessage = null;
  onerror = null;
  closeCount = 0;

  open() { this.readyState = OPEN; }
  message(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
  error() {
    this.readyState = CONNECTING;
    this.onerror?.(new Event("error"));
  }
  close() {
    this.readyState = CLOSED;
    this.closeCount += 1;
  }
}

function createHarness({ readinessTimeoutMs = 100, reconnectDelayMs = 5, silenceTimeoutMs } = {}) {
  const sources = [];
  const events = [];
  const unexpectedErrors = [];
  const resumed = [];
  let activeSession = "session-a";
  let demand = false;
  const connection = new AgentEventConnection({
    createSource(sessionId) {
      const source = new FakeEventSource();
      source.sessionId = sessionId;
      sources.push(source);
      return source;
    },
    onEvent(event) { events.push(event); },
    onResumed(sessionId) { resumed.push({ sessionId, after: events.at(-1)?.type }); },
    shouldMaintain: (sessionId) => demand && sessionId === activeSession,
    readinessTimeoutMs,
    reconnectDelayMs,
    ...(silenceTimeoutMs === undefined ? {} : { silenceTimeoutMs }),
    onUnexpectedError(error) { unexpectedErrors.push(error); },
  });
  return {
    connection,
    sources,
    events,
    unexpectedErrors,
    resumed,
    setActiveSession(sessionId) { activeSession = sessionId; },
    setDemand(value) { demand = value; },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("shares one source and waits past the former transport deadline", async () => {
  const { connection, sources, events } = createHarness();
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");

  assert.equal(sources.length, 1);
  sources[0].open();
  await wait(20);
  sources[0].message({ type: "connected" });
  await Promise.all([first, second]);

  sources[0].message({ type: "agent_start" });
  assert.deepEqual(events.map((event) => event.type), ["connected", "agent_start"]);
});

test("explicit runtime readiness upgrades a read-only file observer before a prompt", async () => {
  const {connection,sources}=createHarness();
  const observed=connection.ensureConnected("session-a");
  sources[0].open();sources[0].message({type:"connected",runtimeAvailable:false});
  await observed;
  const ready=connection.ensureRuntimeConnected("session-a");
  await nextTurn();
  assert.equal(sources[0].closeCount,1);
  assert.equal(sources.length,2);
  sources[1].open();sources[1].message({type:"connected"});
  await ready;
  connection.close();
});

test("a terminal response before readiness stops passive reconnects", async (t) => {
  const {connection,sources,setDemand}=createHarness();
  t.after(()=>connection.close());
  setDemand(true);connection.maintain('session-a');
  sources[0].readyState=CLOSED;
  sources[0].onerror(new Event('error'));
  await wait(15);
  assert.equal(sources.length,1);
  connection.close();
});

test("times out all waiters and closes the stalled source", async () => {
  const { connection, sources } = createHarness({ readinessTimeoutMs: 10 });
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");

  await assert.rejects(first, (error) => error.status === "ready_timeout");
  await assert.rejects(second, (error) => error.status === "ready_timeout");
  assert.equal(sources[0].closeCount, 1);
});

test("manual close rejects waiters and isolates late events", async () => {
  const { connection, sources, events } = createHarness();
  const abandoned = connection.ensureConnected("session-a");
  const oldSource = sources[0];
  connection.close();
  await assert.rejects(abandoned, (error) => error.status === "closed");

  const replacement = connection.ensureConnected("session-a");
  oldSource.open();
  oldSource.message({ type: "connected" });
  await nextTurn();
  assert.deepEqual(events, []);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await replacement;
});

test("surfaces startup errors without retrying or dispatching them", async () => {
  const { connection, sources, events } = createHarness();
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "startup_error", errorMessage: "broken config" });

  await assert.rejects(ready, (error) => (
    error.status === "startup_error" && error.message === "broken config"
  ));
  await wait(10);
  assert.equal(sources.length, 1);
  assert.deepEqual(events, []);
});

test("replaces a previously connected CONNECTING source only once", async () => {
  const { connection, sources } = createHarness();
  const initial = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await initial;

  sources[0].readyState = CONNECTING;
  const first = connection.ensureConnected("session-a");
  const second = connection.ensureConnected("session-a");
  await nextTurn();
  assert.equal(sources.length, 2);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await Promise.all([first, second]);
});

test("passive maintenance retries a transient failure once", async () => {
  const { connection, sources, setDemand } = createHarness();
  setDemand(true);
  connection.maintain("session-a");
  sources[0].error();
  await wait(10);
  assert.equal(sources.length, 2);

  sources[1].open();
  sources[1].message({ type: "connected" });
  await wait(10);
  assert.equal(sources.length, 2);
});

test("an explicit startup error cancels a pending passive retry", async () => {
  const { connection, sources, setDemand } = createHarness();
  setDemand(true);
  connection.maintain("session-a");
  sources[0].error();

  const explicit = connection.ensureConnected("session-a");
  sources[1].open();
  sources[1].message({ type: "startup_error", errorMessage: "terminal" });
  await assert.rejects(explicit, (error) => error.status === "startup_error");
  await wait(10);
  assert.equal(sources.length, 2);
});

test("dropped demand, session switches, and close cannot revive an old retry", async () => {
  const first = createHarness();
  first.setDemand(true);
  first.connection.maintain("session-a");
  first.sources[0].error();
  first.setDemand(false);
  await wait(10);
  assert.equal(first.sources.length, 1);

  const second = createHarness();
  second.setDemand(true);
  second.connection.maintain("session-a");
  second.sources[0].error();
  second.setActiveSession("session-b");
  const ready = second.connection.ensureConnected("session-b");
  second.sources[1].open();
  second.sources[1].message({ type: "connected" });
  await ready;
  await wait(10);
  assert.equal(second.sources.length, 2);

  const closed = createHarness();
  closed.setDemand(true);
  closed.connection.maintain("session-a");
  closed.sources[0].error();
  closed.connection.close();
  await wait(10);
  assert.equal(closed.sources.length, 1);
});

test("a ready but silent stream is reopened instead of hanging forever", async () => {
  const { connection, sources, setDemand } = createHarness({ silenceTimeoutMs: 20, reconnectDelayMs: 5 });
  setDemand(true);
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await ready;
  assert.equal(sources.length, 1);

  // No onerror arrives: this is the stalled-proxy case the watchdog covers.
  await wait(40);

  assert.ok(sources[0].closeCount >= 1, "the silent source is closed");
  assert.ok(sources.length >= 2, "a replacement connection is opened");
  connection.close();
});

test("resume rechecks wall-clock silence without waiting for a timeout callback", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const { connection, sources, setDemand } = createHarness({ silenceTimeoutMs: 90, reconnectDelayMs: 5 });
    setDemand(true);
    const ready = connection.ensureConnected("session-a");
    sources[0].open();
    sources[0].message({ type: "connected" });
    await ready;
    now += 90;
    connection.recheck();
    await wait(10);
    assert.equal(sources[0].closeCount, 1);
    assert.equal(sources.length, 2);
    connection.close();
  } finally {
    Date.now = realNow;
  }
});

test("a heartbeat frame keeps the watchdog from firing", async () => {
  const { connection, sources } = createHarness({ silenceTimeoutMs: 30, reconnectDelayMs: 5 });
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await ready;

  for (let index = 0; index < 4; index += 1) {
    await wait(15);
    sources[0].message({ type: "heartbeat", sessionId: "session-a" });
  }

  assert.equal(sources.length, 1, "a live stream is not reconnected");
  assert.equal(sources[0].closeCount, 0);
  connection.close();
});

test("a malformed frame still proves the path is alive", async () => {
  const { connection, sources } = createHarness({ silenceTimeoutMs: 30, reconnectDelayMs: 5 });
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await ready;

  for (let index = 0; index < 4; index += 1) {
    await wait(15);
    sources[0].onmessage?.({ data: "not json" });
  }

  assert.equal(sources.length, 1);
  connection.close();
});

test("the watchdog stays off when it is disabled", async () => {
  const { connection, sources } = createHarness({ silenceTimeoutMs: 0 });
  const ready = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await ready;
  connection.maintain("session-a");
  await wait(30);
  assert.equal(sources.length, 1);
  connection.close();
});


test("a live stream that drops resumes once it reconnects; deliberate close does not", async () => {
  const { connection, sources, resumed, setDemand, setActiveSession } = createHarness();
  setDemand(true);
  connection.maintain("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await nextTurn();
  assert.deepEqual(resumed, []);

  sources[0].error();
  await wait(15);
  sources[1].error();
  await wait(15);
  sources[2].open();
  sources[2].message({ type: "connected" });
  await nextTurn();
  assert.deepEqual(resumed, [{ sessionId: "session-a", after: "connected" }]);
  sources[2].message({ type: "agent_start" });
  assert.equal(resumed.length, 1);

  connection.close();
  connection.maintain("session-a");
  await nextTurn();
  sources[3].open();
  sources[3].message({ type: "connected" });
  await nextTurn();
  assert.equal(resumed.length, 1);

  sources[3].error();
  setActiveSession("session-b");
  connection.maintain("session-b");
  await nextTurn();
  sources.at(-1).open();
  sources.at(-1).message({ type: "connected" });
  await nextTurn();
  assert.equal(resumed.length, 1);
  connection.close();
});
