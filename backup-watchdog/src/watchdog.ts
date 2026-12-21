import { sendFeishu } from "./feishu";
import { evaluateDestination } from "./health";
import { fetchBackupSettings } from "./nodewarden";
import {
  cooldownMs,
  importDestinations,
  readSnapshot,
  writeSnapshot,
} from "./state";
import type { AlertItem, Env, NotifyState, RunResult } from "./types";
import { baseUrl, formatTime } from "./utils";

export async function runCheck(env: Env): Promise<RunResult> {
  const now = Date.now();
  const result: RunResult = {
    checkedAt: new Date(now).toISOString(),
    destinations: [],
    notified: [],
  };
  const cooldown = cooldownMs(env);
  const [snapshot, settings] = await Promise.all([
    readSnapshot(env),
    fetchBackupSettings(env).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
    ),
  ]);
  if (settings instanceof Error) {
    const message = settings.message;
    result.error = message;
    if (
      !snapshot.unreachable ||
      now - snapshot.unreachable.notifiedAt >= cooldown
    ) {
      await sendFeishu(env, [
        {
          level: "error",
          title: "无法读取 NodeWarden 备份状态",
          lines: [`地址：${baseUrl(env)}`, `错误：${message}`],
        },
      ]);
      snapshot.unreachable = { kind: "unreachable", notifiedAt: now };
      await writeSnapshot(env, snapshot);
      result.notified.push("unreachable");
    }
    return result;
  }

  const alerts: AlertItem[] = [];
  if (snapshot.unreachable) {
    alerts.push({
      level: "ok",
      title: "NodeWarden 状态已恢复可读取",
      lines: [`地址：${baseUrl(env)}`],
    });
    result.notified.push("unreachable-recovered");
  }

  const previousStates =
    snapshot.destinations ??
    (await importDestinations(env, settings.destinations));
  const active: Record<string, NotifyState> = {};
  for (const destination of settings.destinations) {
    const health = evaluateDestination(
      destination,
      now,
      Number(env.STALE_GRACE_HOURS),
    );
    result.destinations.push({
      id: destination.id,
      name: destination.name,
      kind: health.kind,
    });

    const key = `dest:${destination.id}`;
    const previous = previousStates[key];
    if (health.kind === "pending") {
      if (previous) active[key] = previous;
      continue;
    }

    if (health.kind === "ok" || health.kind === "skipped") {
      // 关闭计划会解除过期提醒，但只有真正成功的备份才发送恢复。
      const success = destination.runtime.lastSuccessAt;
      if (previous && success && Date.parse(success) >= previous.notifiedAt) {
        alerts.push({
          level: "ok",
          title: `${destination.name} · 已恢复正常`,
          lines: [
            `存储类型 ${destination.type}`,
            `上次成功：${formatTime(success)}`,
          ],
        });
        result.notified.push(`${destination.id}:recovered`);
      }
      continue;
    }

    if (
      previous?.kind === health.kind &&
      now - previous.notifiedAt < cooldown
    ) {
      active[key] = previous;
      continue;
    }
    if (health.alert) alerts.push(health.alert);
    active[key] = { kind: health.kind, notifiedAt: now };
    result.notified.push(`${destination.id}:${health.kind}`);
  }

  // 先发卡片再落状态。迁移或静默移除告警时也需要保存。
  if (alerts.length) await sendFeishu(env, alerts);
  const removed =
    Object.keys(active).length < Object.keys(previousStates).length;
  if (!snapshot.destinations || alerts.length || removed) {
    await writeSnapshot(env, { destinations: active });
  }
  return result;
}
