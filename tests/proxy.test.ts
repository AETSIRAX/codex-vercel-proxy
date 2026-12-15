import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { CredentialManager, type CredentialSelectionOptions } from "../src/credential-manager.js";
import { handleRequest } from "../src/index.js";
import { SettingsStore } from "../src/settings.js";
import type { JsonObject, ReportResultInput, SelectedCredential } from "../src/types.js";
import { UsageReporter } from "../src/usage.js";
import { sha256Hex } from "../src/utils.js";

const env = { DATABASE_URL: "postgres://localhost:1/unused" };
const sample = { model: "gpt-6.3-astra", input: "hello" };
const usage = {
  input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 2, cache_write_tokens: 4 },
  codex_rollout_budget_units: 2.5,
};
function completed(output: JsonObject[] = []) {
  return { type: "response.completed", response: { id: "resp_fixture", output, usage } };
}
function sse(...events: JsonObject[]) {
  return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "content-encoding": "gzip", "x-codex-turn-state": "turn", "content-type": "text/event-stream" },
  });
}
type RecordInput = Parameters<UsageReporter["record"]>[1];

function fixture(t: TestContext, send: () => Response = () => sse(completed())) {
  const calls: Array<{ url: string; headers: Headers; body: JsonObject; signal?: AbortSignal | null }> = [];
  const records: RecordInput[] = [];
  const reports: ReportResultInput[] = [];
  const selections: CredentialSelectionOptions[] = [];
  t.mock.method(SettingsStore.prototype, "getAuthSettings", async () => ({ proxyApiKeyHashes: [await sha256Hex("fixture")] }));
  t.mock.method(SettingsStore.prototype, "getSettings", async () => ({ fastMode: true }));
  t.mock.method(SettingsStore.prototype, "proxyKeyDisplayByHash", async () => new Map());
  t.mock.method(CredentialManager.prototype, "selectCredential", async (options: CredentialSelectionOptions) => {
    selections.push(options);
    return options.excludedIds?.length ? null : { id: "1", label: "one", token: "test", accountId: "one" };
  });
  const recover = t.mock.method(CredentialManager.prototype, "recoverUnauthorized",
    async (credential: SelectedCredential) => ({ ...credential, token: "new" }));
  t.mock.method(CredentialManager.prototype, "refreshRateLimitsIfStale", async () => undefined);
  t.mock.method(CredentialManager.prototype, "refreshRateLimits", async () => []);
  t.mock.method(CredentialManager.prototype, "reportResult", async (_: string, report: ReportResultInput) => { reports.push(report); });
  t.mock.method(UsageReporter.prototype, "record", async (_: unknown, input: RecordInput) => { records.push(input); });
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    calls.push({
      url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body ?? "{}")), signal: init.signal,
    });
    return send();
  });
  const request = (path: string, body?: JsonObject, headers?: Record<string, string>, signal?: AbortSignal) =>
    handleRequest(new Request("https://proxy.invalid/v1/" + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer fixture", ...headers },
      body: JSON.stringify(body), signal,
    }), env);
  return { request, reports, records, calls, selections, recover };
}

test("model discovery keeps the local listing separate from conditional native catalogs", async (t) => {
  const f = fixture(t, () => new Response(null, { status: 304, headers: { etag: "v2" } }));
  const list = await (await f.request("models")).json();
  assert.equal(list.data[0].id, "gpt-6.3-astra");
  assert.equal(list.data.length, 12);
  assert.equal(f.calls.length, 0);
  const res = await f.request("models?client_version=0.177.1&other=x", undefined, { "if-none-match": "v2" });
  assert.equal(res.status, 304);
  assert.equal(res.headers.get("etag"), "v2");
  assert.equal(f.calls[0].headers.get("if-none-match"), "v2");
  assert.match(f.calls[0].url, /models\?client_version=0.177.1$/);
});

test("generic requests derive defaults and synchronize cache, thread, session, exclusion and routing headers", async (t) => {
  const f = fixture(t);
  const res = await f.request("responses", {
    ...sample, instructions: "short", text: { format: { type: "text" } },
  }, {
    "thread-id": "thread-A", "x-codex-routing-hint": "model=old;tier=flex",
    "x-codex-exclude": "tools,usage.attribution", "x-codex-exclude-stream-fields": "delta.sequence_number",
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-codex-turn-state"), "turn");
  const { body, headers } = f.calls[0];
  assert.equal(headers.get("x-codex-routing-hint"), "model=gpt-6.3-astra;tier=priority");
  assert.equal(headers.get("x-codex-exclude"), "tools,usage.attribution");
  assert.equal(headers.get("x-codex-exclude-stream-fields"), "delta.sequence_number");
  assert.equal(headers.get("session-id"), "thread-A");
  assert.deepEqual(Object.keys(body).slice(0, 3), ["model", "stream", "service_tier"]);
  assert.equal(body.prompt_cache_key, "thread-A");
  assert.equal(body.tool_choice, "auto");
  assert.deepEqual(body.reasoning, { effort: "low", context: "all_turns" });
  assert.deepEqual(body.text, { format: { type: "text" }, verbosity: "low" });
  assert.equal(body.instructions, undefined);
  assert.equal((body.input as JsonObject[])[0].role, "developer");
  await f.request("responses", { ...sample, prompt_cache_key: "explicit" });
  assert.equal(f.selections[1].affinityKey, "explicit");
  assert.equal(f.calls[1].headers.get("thread-id"), "explicit");
  await f.request("responses", sample);
  assert.equal(f.selections[2].affinityKey, undefined);
});

test("native lite request preserves incremental tool declarations, encrypted history and omitted options", async (t) => {
  const f = fixture(t);
  const native: JsonObject = {
    model: "future-model", stream: true, store: false, parallel_tool_calls: false, tool_choice: "auto",
    reasoning: { effort: "xhigh", context: "all_turns" }, client_metadata: { custom: "yes" },
    input: [
      { type: "additional_tools", id: "at_a", tools: [] },
      { type: "compaction", encrypted_content: "fixture" },
      { type: "additional_tools", id: "at_b", tools: [{ type: "web_search" }] },
      { type: "compaction_trigger" },
    ],
    tools: [{ type: "function", name: "review", defer_loading: true }],
    include: ["reasoning.encrypted_content", "output.encrypted_content"],
    stream_options: { new_field: true }, prompt_cache_options: { test: true }, request_country: "SG",
  };
  const response = await f.request("responses", native, { "x-openai-internal-codex-responses-lite": "true" });
  await response.text();
  assert.deepEqual(f.calls[0].body, native);
  assert.equal(f.calls[0].headers.get("x-codex-routing-hint"), "model=future-model");
  await f.request("responses", {
    ...sample, model: "gpt-5.5", client_metadata: {}, tools: [], service_tier: "new_tier",
  }, { "session-id": "session" });
  assert.equal(f.calls[1].body.service_tier, "new_tier");
  assert.equal(f.calls[1].body.prompt_cache_key, undefined);
});

test("reviewer suppresses both tier and supplied hint on Responses, Chat and compact", async (t) => {
  const f = fixture(t);
  for (const path of ["responses", "chat/completions", "responses/compact"]) {
    await f.request(path, { ...sample, service_tier: "priority" }, {
      "x-codex-guardian": "reviewer", "x-codex-routing-hint": "model=old;tier=priority",
    });
  }
  for (const call of f.calls) {
    assert.equal(call.body.service_tier, undefined);
    assert.equal(call.headers.has("x-codex-routing-hint"), false);
  }
});

test("unsupported HTTP continuation fails before selecting an account", async (t) => {
  const f = fixture(t);
  const res = await f.request("responses", { ...sample, previous_response_id: "old" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "unsupported_previous_response_id");
  assert.equal(f.selections.length, 0);
});

for (const [status, code] of [
  [400, "other_invalid_param"], [401, "request_authorization_denied"], [403, "codex_workspace_access_denied"],
  [429, "spend_limit_reached"], [429, "route_rate_limit_exceeded"], [503, "server_is_overloaded"],
] as const) {
  test(code + " is returned without recovery, rotation or credential failure", async (t) => {
    const f = fixture(t, () => Response.json({ detail: { code, type: status === 429 ? "usage_limit_reached" : "unknown" } },
      { status, headers: { "retry-after": "9" } }));
    const res = await f.request("responses", sample);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("retry-after"), "9");
    assert.equal(f.calls.length, 1);
    assert.equal(f.selections.length, 1);
    assert.equal(f.recover.mock.callCount(), 0);
    assert.equal(f.reports.length, 0);
    assert.equal(f.records[0].errorCode, code);
  });
}

test("401 recovery reuses one credential once, with the refreshed bearer token", async (t) => {
  let first = true;
  const f = fixture(t, () => {
    if (!first) return sse(completed());
    first = false;
    return Response.json({ error: { code: "expired" } }, { status: 401 });
  });
  assert.equal((await f.request("responses", sample)).status, 200);
  assert.deepEqual(f.calls.map(call => call.headers.get("authorization")), ["Bearer test", "Bearer new"]);
  assert.equal(f.records.length, 1);
  assert.equal(f.selections.length, 1);
});

test("turn state prevents cross-account replay and pool exhaustion preserves retry advice", async (t) => {
  const f = fixture(t, () => Response.json({ error: { type: "usage_limit_reached" } },
    { status: 429, headers: { "retry-after": "7" } }));
  await f.request("responses", sample, { "x-codex-turn-state": "turn" });
  assert.equal(f.selections.length, 1);
  const res = await f.request("responses", sample);
  assert.equal(f.selections.length, 3);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
});

test("chat tools complete missing arguments once across interleaved deltas and terminal-only calls", async (t) => {
  const a = { type: "function_call", id: "fc_a", name: "a", call_id: "a", arguments: '{"a":1}' };
  const b = { type: "function_call", id: "fc_b", name: "b", call_id: "b", arguments: '{"b":2}' };
  const c = { type: "function_call", id: "fc_c", name: "c", call_id: "c", arguments: "{}" };
  const f = fixture(t, () => sse(
    { type: "response.output_item.added", item: { ...a, arguments: "" }, output_index: 0 },
    { type: "response.function_call_arguments.delta", call_id: "b", delta: '{"b":' },
    { type: "response.output_item.added", item: { ...b, arguments: "" }, output_index: 1 },
    { type: "response.output_item.done", item: a, output_index: 0 },
    { type: "response.function_call_arguments.done", item_id: "fc_b", arguments: b.arguments },
    completed([a, b, c]),
  ));
  const res = await f.request("chat/completions", { messages: [], stream: true, stream_options: { include_usage: true } });
  assert.equal(res.headers.has("content-encoding"), false);
  const data = (await res.text()).trim().split("\n\n").map(line => line.slice(6));
  assert.equal(data.pop(), "[DONE]");
  const chunks = data.map(line => JSON.parse(line));
  const calls = chunks.flatMap(chunk => chunk.choices[0]?.delta?.tool_calls ?? []);
  assert.deepEqual(calls.filter(call => call.id).map(call => call.id), ["a", "b", "c"]);
  for (const [index, item] of [a, b, c].entries()) {
    assert.equal(calls.filter(call => call.index === index).map(call => call.function.arguments).join(""), item.arguments);
  }
  assert.equal(chunks.at(-2).choices[0].finish_reason, "tool_calls");
  assert.equal(chunks.at(-1).usage.codex_rollout_budget_units, 2.5);
  assert.equal(chunks.at(-1).usage.prompt_tokens_details.cache_write_tokens, 4);
  const json = await (await f.request("chat/completions", { messages: [] })).json();
  assert.equal(json.choices[0].message.tool_calls.length, 3);
});

test("malformed completion and truncated SSE never report success in either output mode", async (t) => {
  let truncated = false;
  const f = fixture(t, () => truncated ? sse({ type: "response.created" }) : sse({ type: "response.completed", response: {} }));
  for (const path of ["responses", "chat/completions"]) {
    for (const stream of [true, false]) {
      for (truncated of [true, false]) {
        const res = await f.request(path, { ...sample, stream });
        assert.equal(res.status, stream ? 200 : 502);
        assert.match(await res.text(), /bad_upstream_response/);
      }
    }
  }
  assert.equal(f.reports.length, 0);
  assert.equal(f.records.length, 8);
  assert.ok(f.records.every(record => record.statusCode === 502));
});

test("incomplete responses retain partial output, reason and metered usage", async (t) => {
  let reason = "max_output_tokens";
  const f = fixture(t, () => sse(
    { type: "response.output_item.done", item: { type: "message", status: "incomplete" } },
    { type: "response.incomplete", response: { id: "r1", incomplete_details: { reason }, usage } },
  ));
  const res = await f.request("responses", sample);
  assert.equal(res.status, 502);
  const partial = (await res.json()).response;
  assert.equal(partial.id, "r1");
  assert.equal(partial.output.length, 1);
  assert.deepEqual(f.records[0].response, partial);
  reason = "interrupted";
  const interrupted = await f.request("responses", sample);
  assert.equal(interrupted.status, 200);
  assert.equal((await interrupted.json()).end_turn, false);
});

test("a connection failure or timeout is metered once without exposing transport details", async (t) => {
  let timeout = false;
  const f = fixture(t, () => { throw timeout ? new DOMException("test", "TimeoutError") : new Error("private"); });
  const res = await f.request("responses", sample);
  assert.equal(res.status, 502);
  assert.doesNotMatch(await res.text(), /private/);
  timeout = true;
  assert.equal((await f.request("responses", sample)).status, 504);
  assert.deepEqual(f.records.map(record => record.statusCode), [502, 504]);
  assert.equal(f.reports.length, 0);
});

test("disconnect cancels upstream reads for streaming and aggregated requests", async (t) => {
  let cancelled = 0;
  const abort = new AbortController();
  const f = fixture(t, () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
    },
    cancel() { cancelled++; },
  })));
  const res = await f.request("responses", { ...sample, stream: true });
  await res.body?.cancel();
  const pending = f.request("chat/completions", sample, {}, abort.signal);
  for (let i = 0; i < 100 && f.calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.calls.length, 2);
  abort.abort();
  assert.equal((await pending).status, 499);
  assert.equal(f.calls[1].signal?.aborted, true);
  assert.equal(cancelled, 2);
  assert.equal(f.reports.length, 0);
  assert.deepEqual(f.records.map(record => record.statusCode), [499, 499]);
});

test("chat emits a terminal-only tool and restores the original long function name", async (t) => {
  const name = "tool_" + "x".repeat(80);
  const f = fixture(t, () => sse(completed([
    { type: "function_call", id: "fc_1", call_id: "call_1", name: name.slice(0, 64), arguments: "{}" },
  ])));
  const response = await f.request("chat/completions", {
    messages: [], stream: true, tools: [{ type: "function", function: { name, parameters: { type: "object" } } }],
  });
  const data = await response.text();
  assert.ok(data.includes(name));
  assert.ok(data.includes('"finish_reason":"tool_calls"'));
  assert.equal(data.split('"id":"call_1"').length, 2);
});

test("native non-Lite reviewer replay keeps deferred declarations without switching to Lite", async (t) => {
  const f = fixture(t);
  const tools = [{ type: "function", name: "replay", defer_loading: true }];
  await f.request("responses", {
    model: "gpt-5.5", input: [{ type: "additional_tools", tools: [] }], tools,
  }, { "x-codex-guardian": "reviewer" });
  assert.equal(f.calls[0].headers.has("x-openai-internal-codex-responses-lite"), false);
  assert.deepEqual(f.calls[0].body.tools, tools);
});

test("a chat SSE failure keeps event retry advice and never claims a normal finish", async (t) => {
  const f = fixture(t, () => sse({
    type: "error", error: { code: "route_rate_limit_exceeded" }, headers: { "retry-after": 3 },
  }));
  const response = await f.request("chat/completions", { messages: [], stream: true });
  const text = await response.text();
  assert.match(text, /"retry_after":3/);
  assert.doesNotMatch(text, /"finish_reason":"stop"/);
  assert.equal(f.reports.length, 0);
  assert.equal(f.records[0].statusCode, 429);
});
