import { resolveCodexCredentialAffinityKey } from "./codex-affinity.js";
import {
  isCredentialFailure, parseRetryAfterSeconds, type ResponseStreamError,
} from "./codex-errors.js";
import { credentialManager } from "./credential-manager.js";
import type { AppEnv } from "./env.js";
import { isUsageLimitErrorType, parseRateLimitHeaders } from "./rate-limits.js";
import type { SelectedCredential } from "./types.js";
import { errorResponse, isRecord, stringValue } from "./utils.js";

const MAX_CREDENTIAL_ATTEMPTS = 8;

interface UpstreamResult {
  response: Response;
  credential: SelectedCredential;
}

interface UpstreamFailure {
  response: Response;
  errorCode: string;
  credential?: SelectedCredential;
}

export function normalizedUpstreamHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
  return headers;
}

export function transportError(error: unknown, signal: AbortSignal): ResponseStreamError {
  const cancelled = signal.aborted;
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return {
    status: cancelled ? 499 : timedOut ? 504 : 502,
    code: cancelled ? "client_cancelled" : timedOut ? "upstream_timeout" : "bad_upstream_response",
    message: cancelled ? "client cancelled request" : timedOut ? "upstream timeout" : "upstream connection failed",
    credentialFailure: false,
  };
}

// Bound the wait for HTTP headers. Successful SSE streams switch to an idle
// timeout per read. Keep the request signal attached for the entire transfer.
export async function fetchUpstream(
  request: Request, url: URL | string, init: RequestInit, sse = false,
): Promise<Response> {
  if (!sse) {
    // Images and catalogs can be large. Keep successful JSON bodies streaming.
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]);
    const response = await fetch(url, { ...init, signal });
    return new Response(response.body, {
      status: response.status, statusText: response.statusText, headers: normalizedUpstreamHeaders(response.headers),
    });
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new DOMException("upstream timeout", "TimeoutError")), 90_000);
  try {
    const signal = AbortSignal.any([request.signal, timeout.signal]);
    const response = await fetch(url, { ...init, signal });
    if (response.ok) return response;
    const body = response.body ? await response.arrayBuffer() : null;
    return new Response(body, {
      status: response.status, statusText: response.statusText, headers: normalizedUpstreamHeaders(response.headers),
    });
  } finally {
    clearTimeout(timer);
  }
}

function summarizeErrorBody(body: string): { code?: string; errorType?: string } {
  try {
    const value: unknown = JSON.parse(body);
    if (isRecord(value)) {
      const detail = isRecord(value.detail) ? value.detail : {};
      const nested = isRecord(value.error) ? value.error : {};
      return {
        code: stringValue(detail.code) ?? stringValue(nested.code) ?? stringValue(value.code),
        errorType: stringValue(detail.type) ?? stringValue(nested.type) ?? stringValue(value.type),
      };
    }
  } catch {
    // Preserve non-JSON HTTP errors as received.
  }
  return {};
}

export async function reportCredentialError(
  env: AppEnv, credential: SelectedCredential, response: Response, error: ResponseStreamError,
): Promise<void> {
  if (!error.credentialFailure) return;
  const manager = credentialManager(env);
  const usageType = [error.errorType, error.code].find(isUsageLimitErrorType);
  let rateLimits = parseRateLimitHeaders(response.headers);
  if (error.status === 429 && usageType) {
    try {
      rateLimits = await manager.refreshRateLimits(credential);
    } catch {
      console.warn("could not refresh upstream rate limits");
    }
  }
  await manager.reportResult(credential.id, {
    ok: false,
    status: error.status,
    retryAfterSeconds: error.retryAfterSeconds,
    errorType: usageType ?? error.errorType ?? error.code,
    message: error.code,
    rateLimits: rateLimits.length > 0 ? rateLimits : undefined,
  }).catch(() => console.warn("could not record upstream credential error"));
}

export async function fetchWithRotation(
  request: Request, env: AppEnv, promptCacheKey: string | undefined,
  send: (credential: SelectedCredential) => Promise<Response>, allowNotModified = false,
): Promise<UpstreamResult | UpstreamFailure> {
  const manager = credentialManager(env);
  const excluded: string[] = [];
  const affinityKey = resolveCodexCredentialAffinityKey(request, promptCacheKey);
  let lastError: UpstreamFailure | undefined;
  const unavailable = (): UpstreamFailure => lastError ?? {
    response: errorResponse(503, "no available codex credential", "credential_unavailable"),
    errorCode: "credential_unavailable",
  };
  for (let attempt = 0; attempt < MAX_CREDENTIAL_ATTEMPTS; attempt++) {
    let credential: SelectedCredential | null = null;
    try {
      request.signal.throwIfAborted();
      credential = await manager.selectCredential({ excludedIds: [...excluded], affinityKey });
      if (!credential) return unavailable();
      let retried = false;
      for (;;) {
        request.signal.throwIfAborted();
        const response = await send(credential);
        if (response.ok || (allowNotModified && response.status === 304)) return { credential, response };
        const body = await response.text();
        const { code, errorType } = summarizeErrorBody(body);
        const errorCode = code ?? errorType ?? "upstream_error";
        lastError = {
          credential, errorCode,
          response: new Response(body, {
            status: response.status, statusText: response.statusText, headers: normalizedUpstreamHeaders(response.headers),
          }),
        };
        if (!isCredentialFailure(response.status, code, errorType)) return lastError;

        if (response.status === 401 && !retried) {
          const recovered = await manager.recoverUnauthorized(credential);
          if (recovered) {
            credential = recovered;
            retried = true;
            continue;
          }
          // Refresh owns its own failure accounting, including lock contention.
        } else {
          await reportCredentialError(env, credential, response, {
            code: errorCode, errorType, message: errorCode, status: response.status, credentialFailure: true,
            retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after")),
          });
        }
        if (request.headers.has("x-codex-turn-state")) return lastError;
        excluded.push(credential.id);
        break;
      }
    } catch (error) {
      if (!credential && !request.signal.aborted) return unavailable();
      const failure = transportError(error, request.signal);
      return {
        response: errorResponse(failure.status, failure.message, failure.code),
        credential: credential ?? undefined, errorCode: failure.code,
      };
    }
  }
  return unavailable();
}
