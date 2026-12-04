import { parentPort } from "node:worker_threads";
import { appendDurableLiveEventBatch, readDurableLiveEventRecords, type LiveEventAppend } from "./live-event-ledger.ts";
import type { LedgerCommand, LedgerResult } from "./live-event-replay";

const port = parentPort;
if (!port) throw new Error("Live event ledger requires a worker port");

port.on("message", (commands: LedgerCommand[]) => {
  const results: LedgerResult[] = Array.from({ length: commands.length });
  const groups = new Map<string, { root: string; positions: number[]; inputs: LiveEventAppend[] }>();
  const commit = () => {
    for (const { root, inputs, positions } of groups.values()) {
      const cursors = appendDurableLiveEventBatch(inputs, root);
      for (let i = 0; i < cursors.length; ++i) results[positions[i]] = cursors[i];
    }
    groups.clear();
  };
  for (let i = 0; i < commands.length; ++i) {
    const command = commands[i];
    if (command.kind === "read") {
      commit();
      results[i] = readDurableLiveEventRecords(command.sessionId, command.options, command.root);
    } else {
      const key = JSON.stringify([command.root, command.input.deviceId, command.input.sessionId]);
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { root: command.root, positions: [], inputs: [] }));
      group.inputs.push(command.input);
      group.positions.push(i);
    }
  }
  commit();
  port.postMessage(results);
});
