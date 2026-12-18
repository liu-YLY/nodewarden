import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  FEISHU_MESSAGE_URL,
  FEISHU_TOKEN_KEY,
  TOKEN_CACHE_KEY,
} from "../src/config";
import { evaluateDestination } from "../src/health";
import type { BackupDestination } from "../src/types";
import { runCheck } from "../src/watchdog";

const now = Date.parse("2026-12-18T00:00:00Z");
const hour = 3600_000;
const ago = (hours: number) => new Date(now - hours * hour).toISOString();

function destination(id = "a"): BackupDestination {
  return {
    id,
    name: id,
    type: "s3",
    schedule: {
      enabled: true,
      intervalHours: 24,
      startTime: "03:00",
      timezone: "UTC",
    },
    runtime: {
      lastAttemptAt: ago(5),
      lastSuccessAt: ago(5),
      lastErrorAt: null,
      lastErrorMessage: null,
      lastUploadedFileName: null,
    },
  };
}

function setup(t: TestContext, destinations = [destination()]) {
  t.mock.method(Date, "now", () => now);
  const kv = new Map([
    [TOKEN_CACHE_KEY, "test-access"],
    [FEISHU_TOKEN_KEY, "test-tenant"],
  ]);
  const reads: string[] = [];
  const writes: string[] = [];
  const cards: string[] = [];
  const upstream = {
    settings: { destinations } as unknown,
    status: 200,
    messageCode: 0,
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://example.test/api/admin/backup/settings") {
      return Response.json(upstream.settings, { status: upstream.status });
    }
    assert.equal(url, FEISHU_MESSAGE_URL);
    cards.push(JSON.parse(String(init.body)).content);
    return Response.json({ code: upstream.messageCode });
  });
  const env = {
    STATE: {
      async get(key: string) {
        reads.push(key);
        return kv.get(key) ?? null;
      },
      async put(key: string, value: string) {
        writes.push(key);
        kv.set(key, value);
      },
      async delete(key: string) {
        kv.delete(key);
      },
    },
    NW_BASE_URL: "https://example.test",
    NW_CLIENT_ID: "id",
    NW_CLIENT_SECRET: "secret",
    FEISHU_APP_ID: "app",
    FEISHU_APP_SECRET: "secret",
    FEISHU_CHAT_ID: "chat",
    WATCHDOG_TOKEN: "test",
  };
  return { kv, reads, writes, cards, upstream, check: () => runCheck(env) };
}

test("多目的地巡检只读令牌和汇总状态，正常时不写，多个异常合并发送和保存", async (t) => {
  const targets = [destination("a"), destination("b"), destination("c")];
  const { check, reads, writes, cards } = setup(t, targets);
  await check();
  reads.length = writes.length = 0;
  await check();
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 0);
  for (const target of targets) target.runtime.lastErrorAt = ago(1);
  assert.deepEqual((await check()).notified, [
    "a:failed",
    "b:failed",
    "c:failed",
  ]);
  assert.equal(cards.length, 1);
  assert.equal(writes.length, 1);
  assert.deepEqual((await check()).notified, []);
  assert.equal(writes.length, 1);
});

test("读取失败后异常响应不能报恢复，恢复后再次失败立即通知", async (t) => {
  const { check, upstream, cards } = setup(t);
  upstream.status = 503;
  upstream.settings = { error: "private response" };
  assert.deepEqual((await check()).notified, ["unreachable"]);
  upstream.status = 200;
  const invalid = await check();
  assert.ok(invalid.error);
  assert.deepEqual(invalid.notified, []);
  upstream.settings = { destinations: [destination()] };
  assert.deepEqual((await check()).notified, ["unreachable-recovered"]);
  upstream.status = 503;
  assert.deepEqual((await check()).notified, ["unreachable"]);
  assert.equal(cards.length, 3);
  assert.doesNotMatch(cards.join(""), /private response/);
});

test("迁移旧 KV 时保留冷却，重试开始不报恢复，成功后只报一次", async (t) => {
  const target = destination();
  const { check, kv, cards } = setup(t, [target]);
  kv.set("dest:a", JSON.stringify({ kind: "failed", notifiedAt: now - hour }));
  target.runtime.lastErrorAt = ago(1);
  assert.deepEqual((await check()).notified, []);
  target.runtime.lastAttemptAt = ago(0.1);
  target.runtime.lastErrorAt = null;
  assert.deepEqual((await check()).notified, []);
  target.runtime.lastSuccessAt = ago(0);
  assert.deepEqual((await check()).notified, ["a:recovered"]);
  assert.deepEqual((await check()).notified, []);
  assert.equal(cards.length, 1);
});

test("停用过期计划不发恢复，手动备份失败仍告警", async (t) => {
  const target = destination();
  target.runtime.lastAttemptAt = target.runtime.lastSuccessAt = ago(50);
  const { check, cards } = setup(t, [target]);
  assert.deepEqual((await check()).notified, ["a:stale"]);
  target.schedule.enabled = false;
  assert.deepEqual((await check()).notified, []);
  target.runtime.lastErrorAt = ago(1);
  assert.deepEqual((await check()).notified, ["a:failed"]);
  assert.equal(cards.length, 2);
});

test("飞书发送失败不进入冷却，下次继续发送", async (t) => {
  const target = destination();
  target.runtime.lastErrorAt = ago(1);
  const { check, upstream } = setup(t, [target]);
  upstream.messageCode = 1;
  await assert.rejects(check(), /飞书发消息失败/);
  upstream.messageCode = 0;
  assert.deepEqual((await check()).notified, ["a:failed"]);
});

test("上海时间每日 09:00 起每 6 小时，21:00 成功后次日 11:00 宽限期才结束", () => {
  const target = destination();
  target.schedule = {
    enabled: true,
    timezone: "Asia/Shanghai",
    startTime: "09:00",
    intervalHours: 6,
  };
  target.runtime.lastAttemptAt = target.runtime.lastSuccessAt = ago(11);
  assert.equal(evaluateDestination(target, now, 0).kind, "ok");
  assert.equal(evaluateDestination(target, now + 3 * hour, 0).kind, "ok");
  assert.equal(
    evaluateDestination(target, now + 3 * hour + 1, 0).kind,
    "stale",
  );
});

test("首次尝试未结束时暂缓告警，不能无限期掩盖未成功的备份", () => {
  const target = destination();
  target.runtime.lastSuccessAt = null;
  target.runtime.lastAttemptAt = ago(0.1);
  assert.equal(evaluateDestination(target, now, 1).kind, "pending");
  assert.equal(evaluateDestination(target, now + hour, 1).kind, "never");
});

test("调整计划使旧备份重新满足时限，不冒充新备份成功", async (t) => {
  const target = destination();
  target.schedule.intervalHours = 1;
  const { check } = setup(t, [target]);
  assert.deepEqual((await check()).notified, ["a:stale"]);
  target.schedule.intervalHours = 24;
  assert.deepEqual((await check()).notified, []);
});

test("升级时主站不可读，恢复后仍沿用旧目的地的冷却时间", async (t) => {
  const target = destination();
  target.runtime.lastErrorAt = ago(1);
  const { check, kv, upstream } = setup(t, [target]);
  kv.set("dest:a", JSON.stringify({ kind: "failed", notifiedAt: now - hour }));
  kv.set(
    "global:unreachable",
    JSON.stringify({ kind: "unreachable", notifiedAt: now - 6 * hour }),
  );
  upstream.status = 503;
  assert.deepEqual((await check()).notified, ["unreachable"]);
  upstream.status = 200;
  assert.deepEqual((await check()).notified, ["unreachable-recovered"]);
});
