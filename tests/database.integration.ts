import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";

import { CredentialManager } from "../src/credential-manager.js";
import { encryptJson } from "../src/crypto.js";
import { SettingsStore } from "../src/settings.js";
import { createUsageContext, UsageReporter } from "../src/usage.js";
import { sha256Hex } from "../src/utils.js";

// Explicit opt-in only. Never use the app's DATABASE_URL or the public schema.
test("upgrade legacy tables and isolate refresh leases", { timeout: 30_000 }, async (t) => {
  const host = process.env.TEST_PG_SOCKET;
  assert.ok(host?.startsWith("/"));
  const schema = "proxy_test_" + crypto.randomUUID().replaceAll("-", "");
  const sql = postgres({
    host, port: Number(process.env.TEST_PG_PORT ?? 5432), database: "postgres", user: "postgres",
    connection: { search_path: schema }, onnotice: () => {},
  });
  const env = { DATABASE_URL: "postgres://localhost:1/unused", CRED_ENCRYPTION_KEY: crypto.randomUUID() };
  const manager = new CredentialManager(sql, env);
  const email = "fixture@example.invalid";
  const input = { access_token: "old", refresh_token: "original", account_id: "one", email };
  const id = "codex-" + (await sha256Hex(email)).slice(0, 20);
  const now = Date.now();
  t.mock.method(SettingsStore.prototype, "proxyKeyDisplayByHash", async () => new Map());
  let oauth: (params: Record<string, string>) => Promise<Response> = async () => Response.json({ access_token: "new" });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://auth.openai.com/oauth/token");
    return oauth(JSON.parse(String(init.body)));
  });
  try {
    await sql`CREATE SCHEMA ${sql(schema)}`;
    await sql`CREATE TABLE credentials (
      id TEXT PRIMARY KEY, label TEXT, encrypted_json TEXT, disabled BOOLEAN DEFAULT FALSE, last_error TEXT,
      created_at BIGINT, updated_at BIGINT, last_used_at BIGINT, next_retry_at BIGINT, refresh_lock_until BIGINT,
      success_count BIGINT DEFAULT 0, failure_count BIGINT DEFAULT 0
    )`;
    const encrypted = await encryptJson(env.CRED_ENCRYPTION_KEY, { accountId: "one", email });
    await sql`INSERT INTO credentials (id, label, encrypted_json, created_at, updated_at, success_count)
      VALUES (${id}, ${email}, ${encrypted}, ${now}, ${now}, 7)`;

    await t.test("legacy id and counters survive reimport while a second workspace gets its own row", async () => {
      assert.equal((await manager.importCredential(input)).id, id);
      const other = { ...input, account_id: "two", disabled: true };
      const second = await manager.importCredential(other);
      assert.notEqual(second.id, id);
      assert.equal((await manager.importCredential(other)).id, second.id);
      const rows = await manager.listCredentials();
      assert.equal(rows.length, 2);
      assert.equal(rows.find((row) => row.id === id)?.successCount, 7);
    });

    await t.test("same-version refresh is shared and the old refresh token survives an omitted replacement", async () => {
      const stale = await manager.selectCredential();
      assert.ok(stale);
      const calls: string[] = [];
      oauth = async (params) => {
        assert.equal(params.refresh_reason, "unauthorized_recovery");
        calls.push(params.refresh_token);
        return Response.json({ access_token: "new" + calls.length });
      };
      const [a, b] = await Promise.all([manager.recoverUnauthorized(stale), manager.recoverUnauthorized(stale)]);
      assert.ok(a);
      assert.equal(a.token, "new1");
      assert.equal(a.token, b?.token);
      assert.equal((await manager.recoverUnauthorized(a))?.token, "new2");
      assert.deepEqual(calls, ["original", "original"]);
    });

    for (const lateFailure of [false, true]) {
      await t.test("reimport survives a late " + (lateFailure ? "permanent failure" : "success"), async () => {
        await manager.importCredential({ ...input, expired: "2020-01-01T00:00:00Z" });
        oauth = async (params) => {
          assert.equal(params.refresh_reason, "scheduled");
          await manager.importCredential({ ...input, access_token: "replacement" });
          return lateFailure
            ? Response.json({ error: "invalid_grant" }, { status: 400 })
            : Response.json({ access_token: "stale" });
        };
        const result = await manager.refreshDue();
        assert.equal(result.refreshed, 0);
        assert.equal((await manager.selectCredential())?.token, "replacement");
        assert.equal((await manager.listCredentials()).find((row) => row.id === id)?.failureCount, 0);
      });
    }

    await t.test("late failure cannot clear another owner's lease even on identical ciphertext", async () => {
      await manager.importCredential({ ...input, expired: "2020-01-01T00:00:00Z" });
      oauth = async () => {
        await sql`UPDATE credentials SET refresh_lock_owner = 'new-owner' WHERE id = ${id}`;
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      };
      await manager.refreshDue();
      const [row] = await sql`SELECT * FROM credentials WHERE id = ${id}`;
      assert.equal(row.refresh_lock_owner, "new-owner");
      assert.equal(row.disabled, false);
      assert.equal(Number(row.failure_count), 0);
      assert.ok(row.refresh_lock_until);
    });

    await t.test("the active owner disables a permanently rejected token exactly once", async () => {
      await manager.importCredential(input);
      const stale = await manager.selectCredential();
      assert.ok(stale);
      oauth = async () => Response.json({ error: "invalid_grant", detail: "private" }, { status: 400 });
      assert.equal(await manager.recoverUnauthorized(stale), undefined);
      const [row] = await sql`SELECT * FROM credentials WHERE id = ${id}`;
      assert.equal(row.disabled, true);
      assert.equal(row.refresh_lock_owner, null);
      assert.equal(Number(row.failure_count), 1);
      assert.doesNotMatch(row.last_error, /private/);
    });

    await t.test("old usage rows default to zero and fractional units survive every grouping", async () => {
      await sql`CREATE TABLE usage_events (
        id TEXT PRIMARY KEY, created_at BIGINT, completed_at BIGINT, duration_ms BIGINT, endpoint TEXT,
        model TEXT, stream BOOLEAN, credential_id TEXT, client_hash TEXT, client_request_id TEXT,
        upstream_response_id TEXT, status_code INTEGER, error_code TEXT, input_tokens BIGINT, output_tokens BIGINT,
        total_tokens BIGINT, cached_tokens BIGINT, reasoning_tokens BIGINT
      )`;
      await sql`CREATE TABLE usage_hourly (
        hour_start BIGINT, endpoint TEXT, model TEXT, credential_id TEXT, client_hash TEXT, request_count BIGINT,
        input_tokens BIGINT, output_tokens BIGINT, total_tokens BIGINT, cached_tokens BIGINT, reasoning_tokens BIGINT,
        PRIMARY KEY (hour_start, endpoint, model, credential_id, client_hash)
      )`;
      await sql`INSERT INTO usage_events (id, created_at, completed_at, duration_ms, status_code)
        VALUES ('old', ${now}, ${now}, 0, 200)`;
      const reporter = new UsageReporter(sql, env);
      for (const units of [0.25, 2.5]) {
        const context = createUsageContext(new Request("https://example.invalid"), {
          endpoint: "/v1/responses", stream: false, model: "test",
        });
        context.startedAt = now;
        await reporter.record(context, {
          statusCode: 200, response: { usage: {
            input_tokens: 4, input_tokens_details: { cache_write_tokens: 3 }, codex_rollout_budget_units: units,
          } },
        });
      }
      const range = { from: now - 1, to: Date.now() + 1, limit: 10 };
      const events = await reporter.events(range) as { data: Array<{ id: string; cacheWriteTokens: number }> };
      assert.equal(events.data.find((row) => row.id === "old")?.cacheWriteTokens, 0);
      type Totals = { cacheWriteTokens: number; codexRolloutBudgetUnits: number };
      const summary = await reporter.summary(range) as Record<string, Totals | Totals[]>;
      for (const group of ["total", "byHour", "byModel", "byCredential", "byClient"]) {
        const entry = summary[group];
        const row = Array.isArray(entry) ? entry[0] : entry;
        assert.equal(row.cacheWriteTokens, 6);
        assert.equal(row.codexRolloutBudgetUnits, 2.75);
      }
    });
  } finally {
    try {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`;
    } finally {
      await sql.end();
    }
  }
});
