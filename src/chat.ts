import { proxyResponses, type ChatAdapter, type Emit } from "./codex.js";
import { isResponsesLiteModel } from "./codex-payload.js";
import { resolveChatVerbosity } from "./chat-payload.js";
import { ToolCallTracker, toolCallKeysFromEvent } from "./chat-stream-tools.js";
import { configuredModels, type AppEnv } from "./env.js";
import type { JsonObject, JsonValue } from "./types.js";
import { extractTokenUsage } from "./usage.js";
import { contentStringValue, isRecord, stringValue } from "./utils.js";

export async function proxyChatCompletions(request: Request, env: AppEnv, input: JsonObject): Promise<Response> {
  const names = buildShortNameMap(functionToolNames(input.tools));
  const payload = chatToResponses(input, names, env);
  const includeUsage = isRecord(input.stream_options) && input.stream_options.include_usage === true;
  return proxyResponses(request, env, payload, chatAdapter(String(payload.model), names, includeUsage));
}

function chatToResponses(input: JsonObject, originalToolNameMap: Map<string, string>, env: AppEnv): JsonObject {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const responseInput: JsonValue[] = [];

  for (const raw of messages) {
    if (!isRecord(raw)) {
      continue;
    }
    const role = stringValue(raw.role) ?? "user";
    if (role === "tool") {
      responseInput.push({
        type: "function_call_output",
        call_id: stringValue(raw.tool_call_id) ?? "",
        output: normalizeContentText(raw.content),
      });
      continue;
    }

    const content = normalizeMessageContent(raw.content, role);
    const message: JsonObject = {
      type: "message",
      role: role === "system" ? "developer" : role,
      content,
    };
    if (role !== "assistant" || content.length > 0) {
      responseInput.push(message);
    }
    if (role === "assistant") {
      appendAssistantToolCalls(raw, responseInput, originalToolNameMap);
    }
  }

  const modelName = stringValue(input.model) ?? configuredModels(env)[0] ?? "gpt-5.5";
  const payload: JsonObject = {
    model: modelName,
    input: responseInput,
    stream: input.stream === true,
    parallel_tool_calls: input.parallel_tool_calls !== false,
    store: false,
  };
  const reasoning = chatReasoning(input, isResponsesLiteModel(modelName));
  if (reasoning !== undefined) {
    payload.reasoning = reasoning;
    payload.include = ["reasoning.encrypted_content"];
  }
  applyTextFormat(input, payload);
  copyJsonField(input, payload, "prompt_cache_key");
  copyJsonField(input, payload, "previous_response_id");
  copyJsonField(input, payload, "service_tier");
  const tools = convertChatTools(input.tools, originalToolNameMap);
  if (tools.length > 0) {
    payload.tools = tools;
  }
  const toolChoice = convertToolChoice(input.tool_choice, originalToolNameMap);
  if (toolChoice !== undefined) {
    payload.tool_choice = toolChoice;
  }
  return payload;
}

function chatReasoning(input: JsonObject, liteModel: boolean): JsonObject | undefined {
  if (isRecord(input.reasoning)) {
    return structuredClone(input.reasoning) as JsonObject;
  }
  const effort =
    typeof input.reasoning_effort === "number" && Number.isFinite(input.reasoning_effort)
      ? String(input.reasoning_effort)
      : stringValue(input.reasoning_effort);
  if (effort === undefined) {
    return undefined;
  }
  // gpt-5.6 (responses lite) models default to no reasoning summary upstream.
  return liteModel ? { effort } : { effort, summary: "auto" };
}

function normalizeContentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!isRecord(part)) {
      continue;
    }
    const text = contentStringValue(part.text);
    if (text !== undefined) {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

function normalizeMessageContent(content: unknown, role: string): JsonObject[] {
  const textType = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: textType, text: content }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const parts: JsonObject[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part !== "") {
        parts.push({ type: textType, text: part });
      }
      continue;
    }
    if (!isRecord(part)) {
      continue;
    }
    const type = stringValue(part.type);
    if (type === "text") {
      const text = contentStringValue(part.text);
      if (text !== undefined) {
        parts.push({ type: textType, text });
      }
      continue;
    }
    if (role === "user" && type === "image_url") {
      const imageUrl = imageUrlValue(part);
      if (imageUrl !== undefined) {
        parts.push({ type: "input_image", image_url: imageUrl });
      }
      continue;
    }
    if (role === "user" && type === "file") {
      const file = isRecord(part.file) ? part.file : undefined;
      const fileData = stringValue(file?.file_data);
      if (fileData !== undefined) {
        const filePart: JsonObject = { type: "input_file", file_data: fileData };
        const filename = stringValue(file?.filename);
        if (filename !== undefined) {
          filePart.filename = filename;
        }
        parts.push(filePart);
      }
    }
  }
  return parts;
}

function imageUrlValue(part: Record<string, unknown>): string | undefined {
  const imageUrl = part.image_url;
  if (typeof imageUrl === "string") {
    return stringValue(imageUrl);
  }
  if (isRecord(imageUrl)) {
    return stringValue(imageUrl.url);
  }
  return undefined;
}

function appendAssistantToolCalls(
  message: Record<string, unknown>,
  responseInput: JsonValue[],
  nameMap: Map<string, string>,
): void {
  if (!Array.isArray(message.tool_calls)) {
    return;
  }
  for (const toolCall of message.tool_calls) {
    if (!isRecord(toolCall) || stringValue(toolCall.type) !== "function" || !isRecord(toolCall.function)) {
      continue;
    }
    const name = stringValue(toolCall.function.name) ?? "";
    responseInput.push({
      type: "function_call",
      call_id: stringValue(toolCall.id) ?? "",
      name: nameMap.get(name) ?? shortenNameIfNeeded(name),
      arguments: contentStringValue(toolCall.function.arguments) ?? "",
    });
  }
}

function functionToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  const names: string[] = [];
  for (const tool of tools) {
    if (!isRecord(tool) || stringValue(tool.type) !== "function" || !isRecord(tool.function)) {
      continue;
    }
    const name = stringValue(tool.function.name);
    if (name !== undefined) {
      names.push(name);
    }
  }
  return names;
}

function convertChatTools(tools: unknown, nameMap: Map<string, string>): JsonValue[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  const out: JsonValue[] = [];
  for (const tool of tools) {
    if (!isRecord(tool)) {
      continue;
    }
    const type = stringValue(tool.type);
    if (type !== undefined && type !== "function") {
      out.push(structuredClone(tool) as JsonObject);
      continue;
    }
    if (type !== "function" || !isRecord(tool.function)) {
      continue;
    }
    const item: JsonObject = { type: "function" };
    const name = stringValue(tool.function.name);
    if (name !== undefined) {
      item.name = nameMap.get(name) ?? shortenNameIfNeeded(name);
    }
    copyJsonField(tool.function, item, "description");
    copyJsonField(tool.function, item, "parameters");
    copyJsonField(tool.function, item, "strict");
    out.push(item);
  }
  return out;
}

function convertToolChoice(toolChoice: unknown, nameMap: Map<string, string>): JsonValue | undefined {
  if (typeof toolChoice === "string") {
    return toolChoice;
  }
  if (!isRecord(toolChoice)) {
    return undefined;
  }
  const type = stringValue(toolChoice.type);
  if (type === "function") {
    const choice: JsonObject = { type: "function" };
    const source = isRecord(toolChoice.function) ? toolChoice.function : toolChoice;
    const name = stringValue(source.name);
    if (name !== undefined) {
      choice.name = nameMap.get(name) ?? shortenNameIfNeeded(name);
    }
    return choice;
  }
  if (type !== undefined) {
    return structuredClone(toolChoice) as JsonObject;
  }
  return undefined;
}

function applyTextFormat(input: JsonObject, payload: JsonObject): void {
  const text = isRecord(input.text) ? input.text : undefined;
  const responseFormat = isRecord(input.response_format) ? input.response_format : undefined;
  const textOut: JsonObject = {};

  if (responseFormat) {
    const type = stringValue(responseFormat.type);
    if (type === "text") {
      textOut.format = { type: "text" };
    } else if (type === "json_schema" && isRecord(responseFormat.json_schema)) {
      const format: JsonObject = { type: "json_schema" };
      copyJsonField(responseFormat.json_schema, format, "name");
      copyJsonField(responseFormat.json_schema, format, "strict");
      copyJsonField(responseFormat.json_schema, format, "schema");
      textOut.format = format;
    }
  }

  const verbosity = resolveChatVerbosity(input);
  if (verbosity !== undefined) {
    textOut.verbosity = verbosity;
  }
  if (Object.keys(textOut).length > 0) {
    payload.text = textOut;
  }
}

function copyJsonField(from: Record<string, unknown>, to: JsonObject, key: string): void {
  if (!(key in from)) {
    return;
  }
  to[key] = structuredClone(from[key]) as JsonValue;
}

function shortenNameIfNeeded(name: string): string {
  const limit = 64;
  if (name.length <= limit) {
    return name;
  }
  if (name.startsWith("mcp__")) {
    const index = name.lastIndexOf("__");
    if (index > 0) {
      const candidate = `mcp__${name.slice(index + 2)}`;
      return candidate.length > limit ? candidate.slice(0, limit) : candidate;
    }
  }
  return name.slice(0, limit);
}

function buildShortNameMap(names: string[]): Map<string, string> {
  const limit = 64;
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const name of names) {
    let candidate = shortenNameIfNeeded(name);
    if (used.has(candidate)) {
      const base = candidate;
      for (let index = 1; ; index += 1) {
        const suffix = `_${index}`;
        candidate = `${base.slice(0, Math.max(0, limit - suffix.length))}${suffix}`;
        if (!used.has(candidate)) {
          break;
        }
      }
    }
    used.add(candidate);
    out.set(name, candidate);
  }
  return out;
}

function responseToChat(response: JsonValue, model: string, nameMap: Map<string, string>): JsonObject {
  const now = Math.floor(Date.now() / 1000);
  const responseRecord = isRecord(response) ? response : {};
  const output = chatOutputFromResponse(response, nameMap);
  const message: JsonObject = {
    role: "assistant",
    content: output.content !== "" ? output.content : output.toolCalls.length > 0 ? null : "",
  };
  if (output.reasoning !== "") {
    message.reasoning_content = output.reasoning;
  }
  if (output.toolCalls.length > 0) {
    message.tool_calls = output.toolCalls as JsonValue;
  }
  const usageOut = chatUsage(response);
  return {
    id: stringValue(responseRecord.id) ?? `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: now,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: output.toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: usageOut,
  };
}

interface ChatOutput {
  content: string;
  reasoning: string;
  toolCalls: JsonObject[];
}

function chatOutputFromResponse(response: JsonValue, nameMap: Map<string, string>): ChatOutput {
  const out: ChatOutput = { content: "", reasoning: "", toolCalls: [] };
  if (!isRecord(response)) {
    return out;
  }
  const output = Array.isArray(response.output) ? response.output : [];
  for (const item of output) {
    if (!isRecord(item)) {
      continue;
    }
    const type = stringValue(item.type);
    if (type === "message") {
      out.content += messageOutputText(item);
      continue;
    }
    if (type === "reasoning") {
      out.reasoning += reasoningSummaryText(item);
      continue;
    }
    if (type === "function_call") {
      out.toolCalls.push(toolCallFromCodexItem(item, out.toolCalls.length, nameMap));
    }
  }
  return out;
}

function messageOutputText(item: Record<string, unknown>): string {
  if (!Array.isArray(item.content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part)) {
      continue;
    }
    const type = stringValue(part.type);
    const text = contentStringValue(part.text);
    if (text !== undefined && (type === "output_text" || type === "text")) {
      parts.push(text);
    }
  }
  return parts.join("");
}

function reasoningSummaryText(item: Record<string, unknown>): string {
  if (!Array.isArray(item.summary)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of item.summary) {
    if (!isRecord(part)) {
      continue;
    }
    const text = contentStringValue(part.text);
    if (text !== undefined) {
      parts.push(text);
    }
  }
  return parts.join("");
}

function toolCallFromCodexItem(item: Record<string, unknown>, index: number, nameMap: Map<string, string>): JsonObject {
  const callId = stringValue(item.call_id) ?? stringValue(item.id) ?? `call_${crypto.randomUUID()}`;
  const name = restoreToolName(contentStringValue(item.name) ?? "", nameMap);
  return {
    index,
    id: callId,
    type: "function",
    function: {
      name,
      arguments: contentStringValue(item.arguments) ?? "",
    },
  };
}

function restoreToolName(name: string, nameMap: Map<string, string>): string {
  for (const [original, shortened] of nameMap) {
    if (shortened === name) {
      return original;
    }
  }
  return name;
}

function chatAdapter(model: string, names: Map<string, string>, includeUsage: boolean): ChatAdapter {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const tracker = new ToolCallTracker();
  let content = "";
  let reasoning = "";
  const delta = (emit: Emit, payload: JsonObject, finishReason: string | null = null): void => {
    emit(chatDelta(id, created, model, payload, finishReason));
  };

  function tool(event: JsonObject, emit: Emit): void {
    const item = isRecord(event.item) ? event.item : undefined;
    if (item && item.type !== "function_call") return;
    const keys = toolCallKeysFromEvent(event);
    const slot = tracker.resolve(keys) ?? tracker.add(keys);
    if (event.type === "response.function_call_arguments.delta") {
      slot.argumentsText += contentStringValue(event.delta) ?? "";
    } else {
      // done and completed are snapshots. Emit only a missing suffix, never a
      // second copy of the arguments or a second announcement.
      const snapshot = contentStringValue(item?.arguments ?? event.arguments);
      if (snapshot?.startsWith(slot.argumentsText)) slot.argumentsText = snapshot;
    }
    const args = slot.argumentsText.slice(slot.sentLength);
    if (!slot.announced) {
      if (!item) return; // Buffer early argument deltas until identity arrives.
      const call = toolCallFromCodexItem({ ...item, arguments: args }, slot.index, names);
      delta(emit, { tool_calls: [call] });
      slot.announced = true;
    } else if (args) {
      delta(emit, { tool_calls: [{ index: slot.index, function: { arguments: args } }] });
    }
    slot.sentLength = slot.argumentsText.length;
  }

  return {
    aggregate: (response) => responseToChat(response, model, names),
    start: (emit) => delta(emit, { role: "assistant" }),
    event(event, emit) {
      const text = contentStringValue(event.delta);
      switch (event.type) {
        case "response.reasoning_summary_text.delta":
          if (text) {
            reasoning += text;
            delta(emit, { reasoning_content: text });
          }
          break;
        case "response.output_text.delta":
          if (text) {
            content += text;
            delta(emit, { content: text });
          }
          break;
        case "response.output_item.added":
        case "response.output_item.done":
          if (isRecord(event.item)) tool(event, emit);
          break;
        case "response.function_call_arguments.delta":
        case "response.function_call_arguments.done":
          tool(event, emit);
          break;
      }
    },
    complete(response, emit) {
      const output = chatOutputFromResponse(response, names);
      if (output.reasoning.startsWith(reasoning) && output.reasoning.length > reasoning.length) {
        delta(emit, { reasoning_content: output.reasoning.slice(reasoning.length) });
      }
      if (output.content.startsWith(content) && output.content.length > content.length) {
        delta(emit, { content: output.content.slice(content.length) });
      }
      if (Array.isArray(response.output)) {
        response.output.forEach((item, index) => {
          if (isRecord(item) && item.type === "function_call") tool({ item, output_index: index }, emit);
        });
      }
      delta(emit, {}, tracker.count > 0 ? "tool_calls" : "stop");
      if (includeUsage) {
        emit({ id, object: "chat.completion.chunk", created, model, choices: [], usage: chatUsage(response) });
      }
      emit("[DONE]");
    },
    error(error, emit) {
      const chunk = chatError(error.message, error.code, error.retryAfterSeconds);
      if (error.partial) chunk.response = error.partial;
      emit(chunk);
      emit("[DONE]");
    },
  };
}

function chatDelta(
  id: string,
  created: number,
  model: string,
  delta: JsonObject,
  finishReason: string | null,
): JsonObject {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function chatUsage(response: JsonValue): JsonObject {
  const usage = extractTokenUsage(response);
  const usageOut: JsonObject = {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
  };
  if (usage.hasCachedTokens || usage.cacheWriteTokens) {
    const details: JsonObject = { cached_tokens: usage.cachedTokens };
    if (usage.cacheWriteTokens) details.cache_write_tokens = usage.cacheWriteTokens;
    usageOut.prompt_tokens_details = details;
  }
  if (usage.codexRolloutBudgetUnits) {
    usageOut.codex_rollout_budget_units = usage.codexRolloutBudgetUnits;
  }
  if (usage.hasReasoningTokens) {
    usageOut.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  }
  return usageOut;
}

function chatError(message: string, code: string, retryAfterSeconds?: number): JsonObject {
  const error: JsonObject = { message, type: "upstream_error", code };
  if (retryAfterSeconds !== undefined) {
    error.retry_after = retryAfterSeconds;
  }
  return { error };
}
