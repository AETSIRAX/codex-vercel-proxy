import assert from "node:assert/strict";
import test from "node:test";

import { readSseData, readSseDataFromReader } from "../src/sse.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

test("data events are reassembled across chunk boundaries", async () => {
  const events: string[] = [];
  for await (const event of readSseData(streamOf(['data: {"a":', '1}\n\n', "data: [DONE]\n\n"]))) {
    events.push(event.data);
  }
  assert.deepEqual(events, ['{"a":1}', "[DONE]"]);
});

test("cancelling the reader ends the loop like a normal EOF", async () => {
  let pulls = 0;
  const encoder = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(encoder.encode(`data: {"n":${pulls}}\n\n`));
    },
  });
  const reader = upstream.getReader();
  const seen: string[] = [];
  for await (const event of readSseDataFromReader(reader)) {
    seen.push(event.data);
    if (seen.length === 2) {
      await reader.cancel("client went away");
    }
  }
  assert.deepEqual(seen.slice(0, 2), ['{"n":1}', '{"n":2}']);
  assert.ok(seen.length <= 3);
});

test("breaking on a terminal event cancels unread bytes and releases the reader", async () => {
  let cancelled = false;
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: complete\n\n")); },
    cancel() { cancelled = true; },
  });
  for await (const event of readSseData(upstream)) {
    assert.equal(event.data, "complete");
    break;
  }
  assert.equal(cancelled, true);
  assert.equal(upstream.locked, false);
});

test("an idle reader times out and cancels the upstream body", async () => {
  let cancelled = false;
  const upstream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const events = readSseDataFromReader(upstream.getReader(), undefined, 10);
  await assert.rejects(events.next(), { name: "TimeoutError" });
  assert.equal(cancelled, true);
  assert.equal(upstream.locked, false);
});
