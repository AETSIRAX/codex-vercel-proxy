import { scheduleCredentialRateLimitUpdate, scheduleCredentialSuccessUpdate } from "./credential-manager.js";
import {
  buildCodexEndpointUrl, buildCodexRequestHeaders, buildCodexRoutingHint,
  isGuardianReviewerRequest, type CodexJsonEndpointPath,
} from "./codex-endpoint.js";
import { codexBaseURL, type AppEnv } from "./env.js";
import {
  isResponseCompletionEvent, responseMetadataHeaders, responseStreamError, streamErrorResponse,
  type ResponseStreamError,
} from "./codex-errors.js";
import { prepareCodexPayload, responsesOptions } from "./codex-payload.js";
import {
  fetchUpstream, fetchWithRotation, normalizedUpstreamHeaders, reportCredentialError, transportError,
} from "./codex-transport.js";
import { settingsStore } from "./settings.js";
import { readSseData, encodeSseData, parseSseJson } from "./sse.js";
import type { JsonObject, JsonValue } from "./types.js";
import { createUsageContext, scheduleUsageRecord } from "./usage.js";
import {
  isRecord, jsonResponse, numberValue, requestAuthIdentity, stringValue, uuidV5,
} from "./utils.js";

interface OutputItem {
  index?: number;
  item: unknown;
}

interface RequestIdentity {
  sessionId: string;
  threadId: string;
  promptCacheKey: string;
}

export type Emit = (data: JsonObject | string) => void;

export interface ChatAdapter {
  aggregate(response: JsonObject): JsonObject;
  start(emit: Emit): void;
  event(event: JsonObject, emit: Emit): void;
  complete(response: JsonObject, emit: Emit): void;
  error(error: ResponseStreamError, emit: Emit): void;
}

const PROMPT_CACHE_NAME_PREFIX = "codex-vercel-proxy:codex:prompt-cache:";

export async function proxyResponses(
  request: Request, env: AppEnv, input: JsonObject, chat?: ChatAdapter,
): Promise<Response> {
  const settings = await settingsStore(env).getSettings();
  const identity = await resolveRequestIdentity(request, input);
  const options = responsesOptions(request, input);
  const guardianReviewer = isGuardianReviewerRequest(request);
  const payload = await prepareCodexPayload(input, true, settings, identity, {
    ...options, native: !chat && options.native, guardianReviewer,
  });
  const usage = createUsageContext(request, {
    endpoint: chat ? "/v1/chat/completions" : "/v1/responses",
    model: stringValue(payload.model),
    stream: input.stream === true,
  });
  // Keep routing fields before potentially large input, as in ResponsesApiRequest.
  const { model, stream, service_tier, ...rest } = payload;
  const wireBody = JSON.stringify({ model, stream, service_tier, ...rest });
  const upstream = await fetchWithRotation(request, env, stringValue(input.prompt_cache_key), (candidate) => {
    const headers = buildCodexRequestHeaders(request, env, candidate, "text/event-stream", true);
    const liteHeader = "X-OpenAI-Internal-Codex-Responses-Lite";
    if (options.lite) headers.set(liteHeader, "true");
    else headers.delete(liteHeader);
    applyRoutingHint(headers, payload, guardianReviewer);
    headers.set("X-Client-Request-Id", request.headers.get("x-client-request-id")?.trim() || identity.threadId);
    headers.set("originator", request.headers.get("originator")?.trim() || "codex_cli_rs");
    headers.set("session-id", identity.sessionId);
    headers.set("thread-id", identity.threadId);
    return fetchUpstream(request, `${codexBaseURL()}/responses`, {
      method: "POST", headers, body: wireBody,
    }, true);
  });
  const { response } = upstream;
  if ("errorCode" in upstream) {
    scheduleUsageRecord(env, usage, {
      statusCode: response.status, errorCode: upstream.errorCode, credential: upstream.credential,
    });
    return response;
  }
  const { credential } = upstream;
  const source = response.body;
  const failure = async (error: ResponseStreamError): Promise<ResponseStreamError> => {
    scheduleUsageRecord(env, usage, {
      credential, statusCode: error.status, errorCode: error.code, response: error.partial,
    });
    await reportCredentialError(env, credential, response, error);
    return error;
  };
  if (!source) {
    return streamErrorResponse(await failure({
      code: "bad_upstream_response", message: "upstream response body is empty", credentialFailure: false, status: 502,
    }));
  }

  // All four response modes share the terminal-event, cancellation and accounting
  // rules. Only the outward representation differs.
  const consume = async (
    signal: AbortSignal, emit?: Emit,
  ): Promise<{ result: JsonObject } | { error: ResponseStreamError }> => {
    const outputItems: OutputItem[] = [];
    const failTransport = async (error: ResponseStreamError) => {
      if (!chat) emit?.({ type: "error", code: error.code, message: error.message, param: null });
      return { error: await failure(error) };
    };
    try {
      for await (const { data } of readSseData(source, signal)) {
        signal.throwIfAborted();
        const parsed = parseSseJson(data);
        if (!parsed) {
          if (!chat && data !== "[DONE]") emit?.(data);
          continue;
        }
        collectOutputItem(parsed, outputItems);
        const terminal = parsed.type === "response.completed" || parsed.type === "response.incomplete";
        const event = terminal ? patchCompletedOutput(parsed, outputItems) : parsed;
        const error = responseStreamError(event, response.headers);
        if (error) {
          if (terminal && error.code === "bad_upstream_response") return failTransport(error);
          if (!chat) emit?.(event);
          return { error: await failure(error) };
        }
        if (isResponseCompletionEvent(event)) {
          const result = event.response as JsonObject;
          if (emit && chat) chat.complete(result, emit);
          else emit?.(event);
          scheduleCredentialSuccessUpdate(env, credential.id, response.status);
          scheduleUsageRecord(env, usage, { credential, response: result, statusCode: response.status });
          scheduleCredentialRateLimitUpdate(env, credential);
          return { result };
        }
        if (emit && chat) chat.event(event, emit);
        else emit?.(event);
      }
      return failTransport({
        code: "bad_upstream_response", message: "upstream stream ended before response.completed",
        credentialFailure: false, status: 502,
      });
    } catch (error) {
      return failTransport(transportError(error, signal));
    }
  };

  if (!usage.stream) {
    const outcome = await consume(request.signal);
    if ("error" in outcome) return streamErrorResponse(outcome.error);
    return jsonResponse(chat ? chat.aggregate(outcome.result) : outcome.result, {
      headers: responseMetadataHeaders(response),
    });
  }
  const downstream = new AbortController();
  const signal = AbortSignal.any([request.signal, downstream.signal]);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit: Emit = (value) => {
        if (!signal.aborted) controller.enqueue(encodeSseData(value));
      };
      chat?.start(emit);
      const outcome = await consume(signal, emit);
      if ("error" in outcome && !signal.aborted) chat?.error(outcome.error, emit);
      if (!downstream.signal.aborted) controller.close();
    },
    cancel(reason) {
      downstream.abort(reason);
    },
  });
  const headers = normalizedUpstreamHeaders(response.headers);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache");
  return new Response(body, { status: response.status, headers });
}

export async function proxyCodexJsonEndpoint(
  request: Request, env: AppEnv, path: CodexJsonEndpointPath, input?: JsonObject, query?: URLSearchParams,
): Promise<Response> {
  const url = buildCodexEndpointUrl(path, query);
  const upstream = await fetchWithRotation(request, env, stringValue(input?.prompt_cache_key), (candidate) => {
    const headers = buildCodexRequestHeaders(request, env, candidate, "application/json", input !== undefined);
    const payload = input && { ...input };
    if (path === "responses/compact" && payload) {
      const reviewer = isGuardianReviewerRequest(request);
      if (reviewer) delete payload.service_tier;
      applyRoutingHint(headers, payload, reviewer);
    }
    return fetchUpstream(request, url, { method: request.method, headers, body: JSON.stringify(payload) });
  }, path === "models");
  if (!("errorCode" in upstream)) {
    scheduleCredentialSuccessUpdate(env, upstream.credential.id, upstream.response.status);
    scheduleCredentialRateLimitUpdate(env, upstream.credential);
  }
  return upstream.response;
}

function applyRoutingHint(headers: Headers, payload: JsonObject, reviewer: boolean): void {
  headers.delete("X-Codex-Routing-Hint");
  if (reviewer) return;
  const hint = buildCodexRoutingHint(stringValue(payload.model), stringValue(payload.service_tier));
  if (hint !== undefined) headers.set("X-Codex-Routing-Hint", hint);
}

export async function resolveRequestIdentity(request: Request, input: JsonObject): Promise<RequestIdentity> {
  const session = stringValue(request.headers.get("session-id"));
  const thread = stringValue(request.headers.get("thread-id"));
  let promptCacheKey = stringValue(input.prompt_cache_key) ?? session ?? thread;
  if (!promptCacheKey) {
    const identity = requestAuthIdentity(request);
    if (!identity) throw new Error("request auth identity is required");
    promptCacheKey = await uuidV5(`${PROMPT_CACHE_NAME_PREFIX}${identity}`);
  }
  return { sessionId: session ?? thread ?? promptCacheKey, threadId: thread ?? session ?? promptCacheKey, promptCacheKey };
}

function collectOutputItem(event: JsonObject, outputItems: OutputItem[]): void {
  if (event.type !== "response.output_item.done") {
    return;
  }
  if (!("item" in event)) {
    return;
  }
  const index = numberValue(event.output_index);
  outputItems.push({ index, item: event.item });
}

function patchCompletedOutput(event: JsonObject, outputItems: OutputItem[]): JsonObject {
  const response = isRecord(event.response) ? { ...event.response } : undefined;
  if (!response) {
    return event;
  }
  if (event.type === "response.incomplete" && isRecord(response.incomplete_details)
    && response.incomplete_details.reason === "interrupted") {
    response.end_turn = false;
    event = { ...event, response };
  }
  const output = Array.isArray(response.output) ? response.output : undefined;
  if ((response.output != null && !output) || (output && output.length > 0)) {
    return event;
  }
  const sorted = [...outputItems].sort((left, right) => {
    if (left.index === undefined && right.index === undefined) {
      return 0;
    }
    if (left.index === undefined) {
      return 1;
    }
    if (right.index === undefined) {
      return -1;
    }
    return left.index - right.index;
  });
  response.output = sorted.map((entry) => entry.item) as JsonValue;
  return { ...event, response: response as JsonValue };
}
