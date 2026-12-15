import { waitUntil } from "@vercel/functions";
import { rankCredentialIdsByAffinity } from "./codex-affinity.js";
import { decryptJson, encryptJson } from "./crypto.js";
import { database, type Sql } from "./db.js";
import { envString, type AppEnv } from "./env.js";
import { tokenIdentity } from "./jwt.js";
import {
  fetchCredentialRateLimits,
  isUsageLimitErrorType,
  nextResetMillisFromRateLimits,
  normalizeRateLimitSnapshots,
} from "./rate-limits.js";
import type {
  CredentialRefreshSummary,
  CredentialImportResult,
  CredentialStatus,
  PrivateCredential,
  RateLimitSnapshot,
  RefreshSummary,
  ReportResultInput,
  SelectedCredential,
  TokenRefreshResponse,
} from "./types.js";
import {
  booleanValue,
  isRecord,
  isoTime,
  lazySingleton,
  normalizeErrorMessage,
  numberValue,
  optionalDbNumber,
  parseTime,
  requiredDbNumber,
  sha256Hex,
  stringValue,
} from "./utils.js";

const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const REFRESH_DUE_CONCURRENCY = 16;
const RATE_LIMIT_REFRESH_CONCURRENCY = 16;
const DEFAULT_RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS = 60;
const PERMANENT_REFRESH_ERROR_CODES = new Set([
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
]);

interface CredentialDbRow {
  [key: string]: unknown;
  id: string;
  label: string;
  encrypted_json: string;
  disabled: boolean;
  last_error: string | null;
  created_at: number | string | bigint;
  updated_at: number | string | bigint;
  last_used_at: number | string | bigint | null;
  next_retry_at: number | string | bigint | null;
  refresh_lock_until: number | string | bigint | null;
  rate_limits_json: unknown | null;
  rate_limits_updated_at: number | string | bigint | null;
  success_count: number | string | bigint;
  failure_count: number | string | bigint;
}

interface CredentialRow {
  id: string;
  label: string;
  encryptedJson: string;
  disabled: boolean;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  nextRetryAt?: number;
  refreshLockUntil?: number;
  rateLimits?: RateLimitSnapshot[];
  rateLimitsUpdatedAt?: number;
  successCount: number;
  failureCount: number;
}

interface NormalizedImport {
  id?: string;
  label: string;
  disabled: boolean;
  credential: PrivateCredential;
}

interface RefreshStoreResult {
  credential?: PrivateCredential;
  refreshed: boolean;
  // Another instance holds the refresh lock; nothing was attempted here.
  lockHeld?: boolean;
}

// How long recoverUnauthorized waits for a refresh that another instance is
// performing before giving up on the credential for this request.
const CONCURRENT_REFRESH_WAIT_ATTEMPTS = 5;
const CONCURRENT_REFRESH_WAIT_INTERVAL_MS = 1000;

interface RetryDecision {
  nextRetryAt?: number;
  retryAfterSeconds?: number;
}

export interface CredentialSelectionOptions {
  excludedIds?: string[];
  affinityKey?: string;
}

type SqlJsonValue = Parameters<Sql["json"]>[0];

type RefreshReason = "proactive_expiry" | "scheduled" | "unauthorized_recovery" | "forced";

// The lock owner already recorded this failure (or lost the lease).
class RefreshAttemptError extends Error {}

class TokenRefreshError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`token refresh failed with HTTP ${status}${code && /^[a-z_]{1,64}$/.test(code) ? ` (${code})` : ""}`);
  }

  // Mirrors codex-rs classify_refresh_token_failure: an explicit refresh_token_*
  // code, HTTP 401, or a 400 invalid_grant all mean the refresh token is dead.
  get permanent(): boolean {
    if (this.status === 401) {
      return true;
    }
    if (this.code === undefined) {
      return false;
    }
    return PERMANENT_REFRESH_ERROR_CODES.has(this.code) || (this.status === 400 && this.code === "invalid_grant");
  }
}

let _ensureSchema: (() => Promise<void>) | undefined;
function ensureSchema(sql: Sql): Promise<void> {
  _ensureSchema ??= lazySingleton(() => createSchema(sql));
  return _ensureSchema();
}

const refreshInflight = new Map<string, Promise<RefreshStoreResult>>();
const rateLimitRefreshInflight = new Map<string, Promise<RateLimitSnapshot[] | undefined>>();
const rateLimitRefreshAttemptedAt = new Map<string, number>();

export function credentialManager(env: AppEnv): CredentialManager {
  return new CredentialManager(database(env), env);
}

export function scheduleCredentialRateLimitUpdate(env: AppEnv, credential: SelectedCredential): void {
  try {
    const task = credentialManager(env)
      .refreshRateLimitsIfStale(credential)
      .catch((error) => {
        console.error(`rate limit refresh failed: ${normalizeErrorMessage(error)}`);
      });
    waitUntil(task);
  } catch (error) {
    console.error(`rate limit refresh failed: ${normalizeErrorMessage(error)}`);
  }
}

export function scheduleCredentialSuccessUpdate(env: AppEnv, id: string, status: number): void {
  try {
    const task = credentialManager(env)
      .reportResult(id, { ok: true, status })
      .catch((error) => {
        console.error(`credential success update failed: ${normalizeErrorMessage(error)}`);
      });
    waitUntil(task);
  } catch (error) {
    console.error(`credential success update failed: ${normalizeErrorMessage(error)}`);
  }
}

async function createSchema(sql: Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      encrypted_json TEXT NOT NULL,
      disabled BOOLEAN NOT NULL DEFAULT FALSE,
      last_error TEXT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      last_used_at BIGINT,
      next_retry_at BIGINT,
      refresh_lock_until BIGINT,
      refresh_lock_owner TEXT,
      rate_limits_json JSONB,
      rate_limits_updated_at BIGINT,
      success_count BIGINT NOT NULL DEFAULT 0,
      failure_count BIGINT NOT NULL DEFAULT 0
    )
  `;
  await sql`ALTER TABLE credentials ADD COLUMN IF NOT EXISTS refresh_lock_owner TEXT`;
  await sql`ALTER TABLE credentials ADD COLUMN IF NOT EXISTS rate_limits_json JSONB`;
  await sql`ALTER TABLE credentials ADD COLUMN IF NOT EXISTS rate_limits_updated_at BIGINT`;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_credentials_select
      ON credentials(disabled, next_retry_at, refresh_lock_until, last_used_at, created_at)
  `;
}

export class CredentialManager {
  constructor(
    private readonly sql: Sql,
    private readonly env: AppEnv,
  ) {}

  async importCredential(input: unknown): Promise<CredentialImportResult> {
    await ensureSchema(this.sql);
    const normalized = await this.normalizeImport(input);
    const id = normalized.id ?? (await this.defaultCredentialId(normalized.credential));
    const now = Date.now();
    const encrypted = await this.encryptCredential(normalized.credential);
    await this.sql`
      INSERT INTO credentials (
        id, label, encrypted_json, disabled, created_at, updated_at,
        last_used_at, next_retry_at, refresh_lock_until, success_count, failure_count
      )
      VALUES (${id}, ${normalized.label}, ${encrypted}, ${normalized.disabled}, ${now}, ${now}, NULL, NULL, NULL, 0, 0)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        encrypted_json = excluded.encrypted_json,
        disabled = excluded.disabled,
        updated_at = excluded.updated_at,
        last_error = NULL,
        next_retry_at = NULL,
        refresh_lock_until = NULL,
        refresh_lock_owner = NULL,
        rate_limits_json = NULL,
        rate_limits_updated_at = NULL
    `;
    return { id, label: normalized.label, disabled: normalized.disabled };
  }

  async listCredentials(): Promise<CredentialStatus[]> {
    await ensureSchema(this.sql);
    const rows = await this.sql<CredentialDbRow[]>`
      SELECT id, label, encrypted_json, disabled, last_error, created_at, updated_at,
             last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
             success_count, failure_count
        FROM credentials
       ORDER BY created_at ASC
    `;
    const out: CredentialStatus[] = [];
    for (const row of rows) {
      const normalized = normalizeRow(row);
      const credential = await this.decryptCredential(normalized.encryptedJson);
      out.push(this.statusFromRow(normalized, credential));
    }
    return out;
  }

  async selectCredential(options: CredentialSelectionOptions = {}): Promise<SelectedCredential | null> {
    await ensureSchema(this.sql);
    const now = Date.now();
    const exclude = [...new Set(options.excludedIds ?? [])];
    const affinityKey = stringValue(options.affinityKey);
    for (;;) {
      const dbRows = await this.claimCredentialCandidate(now, exclude, affinityKey);
      if (dbRows.length === 0) {
        return null;
      }
      const row = normalizeRow(dbRows[0]);
      try {
        let credential = await this.decryptCredential(row.encryptedJson);
        if (this.shouldRefresh(credential, true)) {
          const result = await this.refreshAndStore(row, credential, "proactive_expiry");
          if (!result.credential) {
            exclude.push(row.id);
            continue;
          }
          credential = result.credential;
        }
        const token = credential.accessToken;
        if (!token) {
          throw new Error("credential has no usable token");
        }
        return {
          id: row.id,
          label: row.label,
          token,
          accountId: credential.accountId,
          fedramp: credential.fedramp,
        };
      } catch (error) {
        exclude.push(row.id);
        if (!(error instanceof RefreshAttemptError)) {
          await this.markFailure(row.id, 0, normalizeErrorMessage(error), {
            retryAfterSeconds: this.failureCooldownSeconds(),
          });
        }
      }
    }
  }

  async reportResult(id: string, input: ReportResultInput): Promise<void> {
    await ensureSchema(this.sql);
    const now = Date.now();
    if (input.rateLimits !== undefined) {
      await this.storeRateLimits(id, input.rateLimits, now);
    }
    if (input.ok) {
      await this.sql`
        UPDATE credentials
           SET success_count = success_count + 1,
               last_error = CASE
                 WHEN next_retry_at IS NULL OR next_retry_at <= ${now} THEN NULL
                 ELSE last_error
               END,
               next_retry_at = CASE
                 WHEN next_retry_at IS NULL OR next_retry_at <= ${now} THEN NULL
                 ELSE next_retry_at
               END,
               updated_at = ${now}
         WHERE id = ${id}
      `;
      return;
    }

    const retry = this.retryForResult(input);
    await this.markFailure(id, input.status, input.message ?? `upstream returned HTTP ${input.status}`, retry);
  }

  // Codex answers an upstream 401 by refreshing the token and replaying the
  // request on the same account; only a failed refresh gives up on it. Returns the
  // refreshed credential, or undefined when the caller should fall back to the
  // regular failure handling.
  async recoverUnauthorized(credential: SelectedCredential): Promise<SelectedCredential | undefined> {
    await ensureSchema(this.sql);
    const row = await this.rowById(credential.id);
    if (!row || row.disabled) {
      return undefined;
    }
    try {
      const current = await this.decryptCredential(row.encryptedJson);
      // Another instance may already have rotated the token; reuse it instead
      // of spending a refresh (refresh tokens are single-use).
      if (current.accountId !== credential.accountId) return undefined;
      if (hasNewerToken(current, credential.token)) {
        return selectedCredentialFrom(row, current);
      }
      if (!current.refreshToken) {
        return undefined;
      }
      const result = await this.refreshAndStore(row, current, "unauthorized_recovery");
      if (result.refreshed && result.credential !== undefined && hasNewerToken(result.credential, credential.token)) {
        return selectedCredentialFrom(row, result.credential);
      }
      if (result.lockHeld) {
        // Lock contention is not a refresh failure: wait for the other
        // instance's token to land and replay with it.
        return this.awaitConcurrentRefresh(credential);
      }
      return undefined;
    } catch (error) {
      if (!(error instanceof RefreshAttemptError)) {
        await this.markFailure(row.id, 0, normalizeErrorMessage(error), {
          retryAfterSeconds: this.failureCooldownSeconds(),
        });
      }
      return undefined;
    }
  }

  private async awaitConcurrentRefresh(stale: SelectedCredential): Promise<SelectedCredential | undefined> {
    for (let attempt = 0; attempt < CONCURRENT_REFRESH_WAIT_ATTEMPTS; attempt += 1) {
      await sleep(CONCURRENT_REFRESH_WAIT_INTERVAL_MS);
      const row = await this.rowById(stale.id);
      if (!row || row.disabled) {
        return undefined;
      }
      const current = await this.decryptCredential(row.encryptedJson);
      if (current.accountId !== stale.accountId) return undefined;
      if (hasNewerToken(current, stale.token)) {
        return selectedCredentialFrom(row, current);
      }
    }
    return undefined;
  }

  async refreshRateLimits(credential: SelectedCredential): Promise<RateLimitSnapshot[]> {
    await ensureSchema(this.sql);
    const snapshots = await fetchCredentialRateLimits(this.env, credential);
    await this.storeRateLimits(credential.id, snapshots);
    await this.applyRateLimitCooldownIfNeeded(credential.id, snapshots);
    return snapshots;
  }

  async refreshRateLimitsIfStale(credential: SelectedCredential): Promise<RateLimitSnapshot[] | undefined> {
    await ensureSchema(this.sql);
    const now = Date.now();
    const minIntervalMs = this.rateLimitRefreshMinIntervalSeconds() * 1000;
    const lastAttemptedAt = rateLimitRefreshAttemptedAt.get(credential.id);
    if (lastAttemptedAt !== undefined && now - lastAttemptedAt < minIntervalMs) {
      return undefined;
    }
    const existing = rateLimitRefreshInflight.get(credential.id);
    if (existing) {
      return existing;
    }
    rateLimitRefreshAttemptedAt.set(credential.id, now);
    const task = this.refreshRateLimitsIfStaleInner(credential, now, minIntervalMs).finally(() => {
      rateLimitRefreshInflight.delete(credential.id);
    });
    rateLimitRefreshInflight.set(credential.id, task);
    return task;
  }

  async setEnabled(id: string, enabled: boolean): Promise<CredentialStatus> {
    await ensureSchema(this.sql);
    const now = Date.now();
    await this.sql`
      UPDATE credentials
         SET disabled = ${!enabled},
             updated_at = ${now},
             next_retry_at = NULL,
             refresh_lock_until = NULL,
             refresh_lock_owner = NULL
       WHERE id = ${id}
    `;
    const row = await this.rowById(id);
    if (!row) {
      throw new Error("credential not found");
    }
    return this.statusFromRow(row, await this.decryptCredential(row.encryptedJson));
  }

  async deleteCredential(id: string): Promise<{ deleted: boolean }> {
    await ensureSchema(this.sql);
    await this.sql`DELETE FROM credentials WHERE id = ${id}`;
    return { deleted: true };
  }

  async refreshCredential(id: string): Promise<CredentialStatus> {
    await ensureSchema(this.sql);
    const row = await this.rowById(id);
    if (!row) {
      throw new Error("credential not found");
    }
    const credential = await this.decryptCredential(row.encryptedJson);
    const result = await this.refreshAndStore(row, credential, "forced");
    if (!result.credential) {
      throw new Error("credential changed or refresh is already in progress");
    }
    if (!result.credential.accessToken) {
      throw new Error("credential has no usable token");
    }
    await this.refreshRateLimits({
      id: row.id,
      label: row.label,
      token: result.credential.accessToken,
      accountId: result.credential.accountId,
      fedramp: result.credential.fedramp,
    });
    const refreshedRow = (await this.rowById(id)) ?? row;
    return this.statusFromRow(refreshedRow, result.credential);
  }

  async refreshCredentials(): Promise<CredentialRefreshSummary> {
    const tokenRefresh = await this.refreshAllTokens();
    const rateLimits = await this.refreshAllRateLimits();
    return { ...tokenRefresh, rateLimits };
  }

  async refreshDue(): Promise<RefreshSummary> {
    await ensureSchema(this.sql);
    const dbRows = await this.sql<CredentialDbRow[]>`
      SELECT id, label, encrypted_json, disabled, last_error, created_at, updated_at,
             last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
             success_count, failure_count
        FROM credentials
       WHERE disabled = FALSE
       ORDER BY created_at ASC
    `;
    const rows = dbRows.map(normalizeRow);
    const results = await mapWithConcurrency(rows, REFRESH_DUE_CONCURRENCY, async (row) => {
      try {
        const credential = await this.decryptCredential(row.encryptedJson);
        if (!this.shouldRefresh(credential, false)) {
          return { refreshed: 0, failed: 0 };
        }
        const result = await this.refreshAndStore(row, credential, "scheduled");
        return { refreshed: result.refreshed ? 1 : 0, failed: 0 };
      } catch (error) {
        if (!(error instanceof RefreshAttemptError)) {
          await this.markFailure(row.id, 0, normalizeErrorMessage(error), {
            retryAfterSeconds: this.failureCooldownSeconds(),
          });
        }
        return { refreshed: 0, failed: 1 };
      }
    });
    return results.reduce<RefreshSummary>(
      (summary, result) => ({
        checked: summary.checked,
        refreshed: summary.refreshed + result.refreshed,
        failed: summary.failed + result.failed,
      }),
      { checked: rows.length, refreshed: 0, failed: 0 },
    );
  }

  private async refreshAllTokens(): Promise<RefreshSummary> {
    await ensureSchema(this.sql);
    const dbRows = await this.sql<CredentialDbRow[]>`
      SELECT id, label, encrypted_json, disabled, last_error, created_at, updated_at,
             last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
             success_count, failure_count
        FROM credentials
       WHERE disabled = FALSE
       ORDER BY created_at ASC
    `;
    const rows = dbRows.map(normalizeRow);
    const results = await mapWithConcurrency(rows, REFRESH_DUE_CONCURRENCY, async (row) => {
      try {
        const credential = await this.decryptCredential(row.encryptedJson);
        const result = await this.refreshAndStore(row, credential, "forced");
        return { refreshed: result.refreshed ? 1 : 0, failed: 0 };
      } catch (error) {
        if (!(error instanceof RefreshAttemptError)) {
          await this.markFailure(row.id, 0, normalizeErrorMessage(error), {
            retryAfterSeconds: this.failureCooldownSeconds(),
          });
        }
        return { refreshed: 0, failed: 1 };
      }
    });
    return results.reduce<RefreshSummary>(
      (summary, result) => ({
        checked: summary.checked,
        refreshed: summary.refreshed + result.refreshed,
        failed: summary.failed + result.failed,
      }),
      { checked: rows.length, refreshed: 0, failed: 0 },
    );
  }

  private async refreshAllRateLimits(): Promise<RefreshSummary> {
    await ensureSchema(this.sql);
    const dbRows = await this.sql<CredentialDbRow[]>`
      SELECT id, label, encrypted_json, disabled, last_error, created_at, updated_at,
             last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
             success_count, failure_count
        FROM credentials
       WHERE disabled = FALSE
       ORDER BY created_at ASC
    `;
    const rows = dbRows.map(normalizeRow);
    const results = await mapWithConcurrency(rows, RATE_LIMIT_REFRESH_CONCURRENCY, async (row) => {
      try {
        const credential = await this.decryptCredential(row.encryptedJson);
        const token = credential.accessToken;
        if (!token) {
          throw new Error("credential has no usable token");
        }
        await this.refreshRateLimits({
          id: row.id,
          label: row.label,
          token,
          accountId: credential.accountId,
          fedramp: credential.fedramp,
        });
        return { refreshed: 1, failed: 0 };
      } catch (error) {
        console.error(`credential rate limit refresh failed for ${row.id}: ${normalizeErrorMessage(error)}`);
        return { refreshed: 0, failed: 1 };
      }
    });
    return results.reduce<RefreshSummary>(
      (summary, result) => ({
        checked: summary.checked,
        refreshed: summary.refreshed + result.refreshed,
        failed: summary.failed + result.failed,
      }),
      { checked: rows.length, refreshed: 0, failed: 0 },
    );
  }

  private async rowById(id: string): Promise<CredentialRow | undefined> {
    const rows = await this.sql<CredentialDbRow[]>`
      SELECT id, label, encrypted_json, disabled, last_error, created_at, updated_at,
             last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
             success_count, failure_count
        FROM credentials
       WHERE id = ${id}
    `;
    return rows[0] ? normalizeRow(rows[0]) : undefined;
  }

  private async claimCredentialCandidate(
    now: number,
    excludedIds: string[],
    affinityKey: string | undefined,
  ): Promise<CredentialDbRow[]> {
    if (affinityKey !== undefined) {
      return this.claimAffinityCredentialCandidate(now, excludedIds, affinityKey);
    }
    if (excludedIds.length === 0) {
      return this.sql<CredentialDbRow[]>`
        WITH candidate AS (
          SELECT id
            FROM credentials
           WHERE disabled = FALSE
             AND (next_retry_at IS NULL OR next_retry_at <= ${now})
             AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
           ORDER BY COALESCE(last_used_at, 0) ASC, failure_count ASC, created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        UPDATE credentials
           SET last_used_at = ${now},
               updated_at = ${now},
               last_error = NULL
         WHERE id = (SELECT id FROM candidate)
         RETURNING id, label, encrypted_json, disabled, last_error, created_at, updated_at,
                   last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
                   success_count, failure_count
      `;
    }
    return this.sql<CredentialDbRow[]>`
      WITH candidate AS (
        SELECT id
          FROM credentials
         WHERE disabled = FALSE
           AND (next_retry_at IS NULL OR next_retry_at <= ${now})
           AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
           AND id NOT IN ${this.sql(excludedIds)}
         ORDER BY COALESCE(last_used_at, 0) ASC, failure_count ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      UPDATE credentials
         SET last_used_at = ${now},
             updated_at = ${now},
             last_error = NULL
       WHERE id = (SELECT id FROM candidate)
       RETURNING id, label, encrypted_json, disabled, last_error, created_at, updated_at,
                 last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
                 success_count, failure_count
    `;
  }

  private async claimAffinityCredentialCandidate(
    now: number,
    excludedIds: string[],
    affinityKey: string,
  ): Promise<CredentialDbRow[]> {
    const candidates =
      excludedIds.length === 0
        ? await this.sql<{ id: string }[]>`
            SELECT id
              FROM credentials
             WHERE disabled = FALSE
               AND (next_retry_at IS NULL OR next_retry_at <= ${now})
               AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
          `
        : await this.sql<{ id: string }[]>`
            SELECT id
              FROM credentials
             WHERE disabled = FALSE
               AND (next_retry_at IS NULL OR next_retry_at <= ${now})
               AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
               AND id NOT IN ${this.sql(excludedIds)}
          `;
    const rankedIds = await rankCredentialIdsByAffinity(
      affinityKey,
      candidates.map((row) => row.id),
    );
    for (const selectedId of rankedIds) {
      const rows = await this.sql<CredentialDbRow[]>`
        WITH candidate AS (
          SELECT id
            FROM credentials
           WHERE id = ${selectedId}
             AND disabled = FALSE
             AND (next_retry_at IS NULL OR next_retry_at <= ${now})
             AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        UPDATE credentials
           SET last_used_at = ${now},
               updated_at = ${now},
               last_error = NULL
         WHERE id = (SELECT id FROM candidate)
         RETURNING id, label, encrypted_json, disabled, last_error, created_at, updated_at,
                   last_used_at, next_retry_at, refresh_lock_until, rate_limits_json, rate_limits_updated_at,
                   success_count, failure_count
      `;
      if (rows.length > 0) {
        return rows;
      }
    }
    return [];
  }

  private async refreshRateLimitsIfStaleInner(
    credential: SelectedCredential,
    now: number,
    minIntervalMs: number,
  ): Promise<RateLimitSnapshot[] | undefined> {
    const rows = await this.sql<{ rate_limits_updated_at: number | string | bigint | null }[]>`
      SELECT rate_limits_updated_at
        FROM credentials
       WHERE id = ${credential.id}
    `;
    const updatedAt = optionalDbNumber(rows[0]?.rate_limits_updated_at, "rate_limits_updated_at");
    if (updatedAt !== undefined && now - updatedAt < minIntervalMs) {
      return undefined;
    }
    return this.refreshRateLimits(credential);
  }

  private async normalizeImport(input: unknown): Promise<NormalizedImport> {
    if (!isRecord(input)) {
      throw new Error("credential import payload must be an object");
    }

    const accessToken = requiredImportString(input, "access_token");
    const refreshToken = requiredImportString(input, "refresh_token");
    const idToken = optionalImportString(input, "id_token");
    const accountId = optionalImportString(input, "account_id");
    const email = optionalImportString(input, "email");
    const expiresAt = optionalImportString(input, "expired");
    const lastRefresh = optionalImportString(input, "last_refresh");
    const tokenType = optionalImportString(input, "type");
    // Fill identity fields from the id_token the way Codex does on login, so an
    // import that only carries raw tokens still gets account id, email and plan.
    const identity = tokenIdentity(accessToken, idToken);
    const resolvedAccountId = accountId ?? identity.accountId;
    const resolvedEmail = email ?? identity.email;
    const label = resolvedEmail || resolvedAccountId || "codex";
    const disabled = booleanValue(input.disabled) ?? false;

    return {
      label,
      disabled,
      credential: {
        accessToken,
        refreshToken,
        idToken,
        tokenType,
        accountId: resolvedAccountId,
        email: resolvedEmail,
        expiresAt: expiresAt ?? identity.expiresAt,
        lastRefresh,
        planType: identity.planType,
        userId: identity.userId,
        fedramp: identity.fedramp,
      },
    };
  }

  private async defaultCredentialId(credential: PrivateCredential): Promise<string> {
    const { email, accountId, userId, refreshToken } = credential;
    const legacySeed = email ?? accountId ?? refreshToken;
    if (!legacySeed) throw new Error("credential identity is required");
    const legacyId = `codex-${(await sha256Hex(legacySeed)).slice(0, 20)}`;
    // Keep the historical id (including usage and success counts) only for
    // the same workspace. A matching email alone is not sufficient.
    const legacy = await this.rowById(legacyId);
    if (legacy) {
      const previous = await this.decryptCredential(legacy.encryptedJson);
      if (previous.accountId === accountId && (!previous.userId || !userId || previous.userId === userId)) {
        return legacyId;
      }
    } else if (!accountId) {
      return legacyId;
    }
    const seed = JSON.stringify([accountId, email?.toLowerCase() ?? userId]);
    return `codex-${(await sha256Hex(seed)).slice(0, 20)}`;
  }

  private statusFromRow(row: CredentialRow, credential: PrivateCredential): CredentialStatus {
    const now = Date.now();
    const expiresAt = parseTime(credential.expiresAt);
    let status: CredentialStatus["status"] = "available";
    if (row.disabled) {
      status = "disabled";
    } else if (!credential.refreshToken && !credential.accessToken) {
      status = "invalid";
    } else if (row.nextRetryAt !== undefined && row.nextRetryAt > now) {
      status = "cooldown";
    } else if (expiresAt !== undefined && expiresAt <= now) {
      status = "expired";
    } else if (this.shouldRefresh(credential, false)) {
      status = "refresh_due";
    }
    return {
      id: row.id,
      label: row.label,
      enabled: !row.disabled,
      status,
      accountId: credential.accountId,
      email: credential.email,
      planType: credential.planType,
      fedramp: credential.fedramp,
      expiresAt: credential.expiresAt,
      lastRefresh: credential.lastRefresh,
      nextRetryAt: isoTime(row.nextRetryAt),
      lastError: row.lastError,
      rateLimits: row.rateLimits,
      rateLimitsUpdatedAt: isoTime(row.rateLimitsUpdatedAt),
      successCount: row.successCount,
      failureCount: row.failureCount,
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  private shouldRefresh(credential: PrivateCredential, enforceExpired: boolean): boolean {
    if (!credential.accessToken && credential.refreshToken) {
      return true;
    }
    const expiresAt = parseTime(credential.expiresAt);
    if (expiresAt === undefined) {
      const last = parseTime(credential.lastRefresh);
      return !!credential.refreshToken && last !== undefined && Date.now() - last >= 8 * 24 * 3600_000;
    }
    const now = Date.now();
    if (expiresAt <= now) {
      return credential.refreshToken !== undefined;
    }
    if (enforceExpired) {
      const lastRefresh = parseTime(credential.lastRefresh);
      if (lastRefresh !== undefined && now - lastRefresh < this.refreshMinIntervalSeconds() * 1000) {
        return false;
      }
    }
    const lead = enforceExpired ? Math.min(300, this.refreshLeadSeconds()) : this.refreshLeadSeconds();
    return expiresAt - now <= lead * 1000 && credential.refreshToken !== undefined;
  }

  private async refreshAndStore(
    row: CredentialRow, credential: PrivateCredential, reason: RefreshReason,
  ): Promise<RefreshStoreResult> {
    // A re-import uses a fresh AES-GCM IV, even for identical contents.
    const key = row.id + ":" + await sha256Hex(row.encryptedJson);
    const existing = refreshInflight.get(key);
    if (existing) return existing;
    const refresh = this.refreshAndStoreInner(row, credential, reason).finally(() => refreshInflight.delete(key));
    refreshInflight.set(key, refresh);
    return refresh;
  }

  private async refreshAndStoreInner(
    row: CredentialRow, current: PrivateCredential, reason: RefreshReason,
  ): Promise<RefreshStoreResult> {
    if (!current.refreshToken) throw new Error("credential has no refresh token");
    const now = Date.now();
    const owner = crypto.randomUUID();
    const lockUntil = now + this.refreshLockSeconds() * 1000;
    const locked = await this.sql`
      UPDATE credentials
         SET refresh_lock_until = ${lockUntil}, refresh_lock_owner = ${owner}, updated_at = ${now}
       WHERE id = ${row.id} AND encrypted_json = ${row.encryptedJson} AND disabled = ${row.disabled}
         AND (refresh_lock_until IS NULL OR refresh_lock_until <= ${now})
       RETURNING id
    `;
    if (!locked.length) return { refreshed: false, lockHeld: true };

    // Compare both the lease and credential version on every write, including
    // failures. A late refresh must not overwrite a new login or clear its lock.
    try {
      const refreshed = await this.refreshWithOpenAI(current.refreshToken, reason);
      const identity = tokenIdentity(refreshed.access_token, refreshed.id_token);
      if (current.accountId && identity.accountId && current.accountId !== identity.accountId) {
        throw new Error("token refresh returned a different workspace");
      }
      const refreshedAt = Date.now();
      const next: PrivateCredential = {
        ...current,
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token ?? current.refreshToken,
        idToken: refreshed.id_token ?? current.idToken,
        tokenType: refreshed.token_type ?? current.tokenType,
        accountId: identity.accountId ?? current.accountId,
        email: identity.email ?? current.email,
        planType: identity.planType ?? current.planType,
        userId: identity.userId ?? current.userId,
        fedramp: identity.fedramp ?? current.fedramp,
        expiresAt: refreshed.expires_in !== undefined
          ? new Date(refreshedAt + refreshed.expires_in * 1000).toISOString()
          : identity.expiresAt,
        lastRefresh: new Date(refreshedAt).toISOString(),
      };
      const saved = await this.sql`
        UPDATE credentials
           SET encrypted_json = ${await this.encryptCredential(next)},
               last_error = NULL, next_retry_at = NULL,
               refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ${refreshedAt}
         WHERE id = ${row.id} AND refresh_lock_owner = ${owner} AND encrypted_json = ${row.encryptedJson}
         RETURNING id
      `;
      if (!saved.length) return { refreshed: false, lockHeld: true };
      return { credential: next, refreshed: true };
    } catch (error) {
      const permanent = isPermanentRefreshFailure(error);
      const message = error instanceof TokenRefreshError ? error.message : "could not refresh credential";
      const failedAt = Date.now();
      await this.sql`
        UPDATE credentials
           SET disabled = disabled OR ${permanent},
               failure_count = failure_count + 1, last_error = ${message},
               next_retry_at = ${permanent ? null : failedAt + this.failureCooldownSeconds() * 1000},
               refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ${failedAt}
         WHERE id = ${row.id} AND refresh_lock_owner = ${owner} AND encrypted_json = ${row.encryptedJson}
      `;
      throw new RefreshAttemptError(message);
    }
  }

  private async refreshWithOpenAI(refreshToken: string, reason: RefreshReason): Promise<TokenRefreshResponse> {
    const response = await fetch(OPENAI_TOKEN_URL, {
      method: "POST",
      signal: AbortSignal.timeout(45_000),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: CODEX_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        refresh_reason: reason,
      }),
    });
    const body = await response.text();
    if (!response.ok) throw new TokenRefreshError(response.status, parseRefreshErrorCode(body));
    const value: unknown = JSON.parse(body);
    const accessToken = isRecord(value) ? stringValue(value.access_token) : undefined;
    if (!isRecord(value) || !accessToken) {
      throw new Error("token refresh response did not include access_token");
    }
    return {
      access_token: accessToken,
      refresh_token: stringValue(value.refresh_token),
      id_token: stringValue(value.id_token),
      token_type: stringValue(value.token_type),
      expires_in: numberValue(value.expires_in),
    };
  }

  private async markFailure(id: string, status: number, message: string, retry: RetryDecision): Promise<void> {
    const now = Date.now();
    const nextRetryAt = retry.nextRetryAt ?? now + Math.max(1, retry.retryAfterSeconds ?? 0) * 1000;
    await this.sql`
      UPDATE credentials
         SET failure_count = failure_count + 1,
             last_error = ${status > 0 ? `HTTP ${status}: ${message}` : message},
             next_retry_at = ${nextRetryAt},
             updated_at = ${now}
       WHERE id = ${id}
    `;
  }

  private retryAfterForStatus(status: number): number {
    if (status === 401 || status === 403) {
      return this.failureCooldownSeconds();
    }
    if (status === 429) {
      return this.failureCooldownSeconds();
    }
    if (status >= 500) {
      return Math.min(60, this.failureCooldownSeconds());
    }
    return 0;
  }

  private retryForResult(input: ReportResultInput): RetryDecision {
    if (input.status === 429 && isUsageLimitErrorType(input.errorType)) {
      const nextRetryAt = nextResetMillisFromRateLimits(input.rateLimits);
      if (nextRetryAt !== undefined) {
        return { nextRetryAt };
      }
    }
    return { retryAfterSeconds: input.retryAfterSeconds ?? this.retryAfterForStatus(input.status) };
  }

  private async storeRateLimits(id: string, snapshots: RateLimitSnapshot[], updatedAt = Date.now()): Promise<void> {
    await this.sql`
      UPDATE credentials
         SET rate_limits_json = ${this.sql.json(snapshots as unknown as SqlJsonValue)},
             rate_limits_updated_at = ${updatedAt},
             updated_at = ${updatedAt}
       WHERE id = ${id}
    `;
  }

  private async applyRateLimitCooldownIfNeeded(
    id: string,
    snapshots: RateLimitSnapshot[],
    now = Date.now(),
  ): Promise<void> {
    const nextRetryAt = nextResetMillisFromRateLimits(snapshots, now);
    if (nextRetryAt === undefined) {
      return;
    }
    await this.sql`
      UPDATE credentials
         SET next_retry_at = CASE
               WHEN next_retry_at IS NULL OR next_retry_at < ${nextRetryAt} THEN ${nextRetryAt}
               ELSE next_retry_at
             END,
             last_error = ${`rate limit remaining is below 10%; cooling down until ${isoTime(nextRetryAt)}`},
             updated_at = ${now}
       WHERE id = ${id}
    `;
  }

  private async encryptCredential(credential: PrivateCredential): Promise<string> {
    return encryptJson(this.encryptionSecret(), credential);
  }

  private async decryptCredential(encrypted: string): Promise<PrivateCredential> {
    return decryptJson<PrivateCredential>(this.encryptionSecret(), encrypted);
  }

  private encryptionSecret(): string {
    const secret = envString(this.env, "CRED_ENCRYPTION_KEY");
    if (!secret) {
      throw new Error("CRED_ENCRYPTION_KEY secret is required");
    }
    return secret;
  }

  private refreshLeadSeconds(): number {
    return numberValue(this.env.REFRESH_LEAD_SECONDS) ?? 2 * 24 * 60 * 60;
  }

  private refreshMinIntervalSeconds(): number {
    return numberValue(this.env.REFRESH_MIN_INTERVAL_SECONDS) ?? 300;
  }

  private failureCooldownSeconds(): number {
    return numberValue(this.env.FAILURE_COOLDOWN_SECONDS) ?? 300;
  }

  private refreshLockSeconds(): number {
    return numberValue(this.env.REFRESH_LOCK_SECONDS) ?? 120;
  }

  private rateLimitRefreshMinIntervalSeconds(): number {
    return (
      numberValue(this.env.RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS) ??
      DEFAULT_RATE_LIMIT_REFRESH_MIN_INTERVAL_SECONDS
    );
  }
}

function normalizeRow(row: CredentialDbRow): CredentialRow {
  return {
    id: row.id,
    label: row.label,
    encryptedJson: row.encrypted_json,
    disabled: row.disabled,
    lastError: row.last_error ?? undefined,
    createdAt: requiredDbNumber(row.created_at, "created_at"),
    updatedAt: requiredDbNumber(row.updated_at, "updated_at"),
    lastUsedAt: optionalDbNumber(row.last_used_at, "last_used_at"),
    nextRetryAt: optionalDbNumber(row.next_retry_at, "next_retry_at"),
    refreshLockUntil: optionalDbNumber(row.refresh_lock_until, "refresh_lock_until"),
    rateLimits: normalizeRateLimitSnapshots(row.rate_limits_json),
    rateLimitsUpdatedAt: optionalDbNumber(row.rate_limits_updated_at, "rate_limits_updated_at"),
    successCount: requiredDbNumber(row.success_count, "success_count"),
    failureCount: requiredDbNumber(row.failure_count, "failure_count"),
  };
}

function isPermanentRefreshFailure(error: unknown): error is TokenRefreshError {
  return error instanceof TokenRefreshError && error.permanent;
}

function parseRefreshErrorCode(body: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const error = value.error;
  if (typeof error === "string") {
    return error.toLowerCase();
  }
  if (isRecord(error)) {
    return stringValue(error.code)?.toLowerCase();
  }
  return stringValue(value.code)?.toLowerCase();
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function optionalImportString(input: Record<string, unknown>, field: string): string | undefined {
  return stringValue(input[field]);
}

function requiredImportString(input: Record<string, unknown>, field: string): string {
  const value = optionalImportString(input, field);
  if (value === undefined) {
    throw new Error(`credential JSON must include ${field}`);
  }
  return value;
}

function hasNewerToken(credential: PrivateCredential, staleToken: string): credential is PrivateCredential & {
  accessToken: string;
} {
  return typeof credential.accessToken === "string" && credential.accessToken !== "" && credential.accessToken !== staleToken;
}

function selectedCredentialFrom(row: CredentialRow, credential: PrivateCredential & { accessToken: string }): SelectedCredential {
  return {
    id: row.id,
    label: row.label,
    token: credential.accessToken,
    accountId: credential.accountId,
    fedramp: credential.fedramp,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
