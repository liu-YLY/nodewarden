import type { BackupDestination, BackupScheduleConfig, Health } from "./types";
import { formatTime, hoursAgo } from "./utils";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// 与主站 backup-config.ts 一致，每天从当地 startTime 重新排期，跨过午夜就停止。
function lastDueSlot(schedule: BackupScheduleConfig, cutoff: number): number {
  const clock = new Intl.DateTimeFormat("en-CA", {
    timeZone: schedule.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  function localMinute(ms: number): number {
    const parts = Object.fromEntries(
      clock.formatToParts(ms).map(({ type, value }) => [type, Number(value)]),
    );
    return Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
    );
  }
  function utcTime(local: number): number {
    return local - (localMinute(local) - local);
  }

  const [hour, minute] = schedule.startTime.split(":").map(Number);
  const midnight = Math.floor(localMinute(cutoff) / DAY) * DAY;
  const start = midnight + hour * HOUR + minute * 60_000;
  let first = utcTime(start);
  if (cutoff < first) {
    first = utcTime(start - DAY);
    cutoff = Math.min(cutoff, utcTime(midnight) - 1);
  }
  const interval = schedule.intervalHours * HOUR;
  return first + Math.floor((cutoff - first) / interval) * interval;
}

export function evaluateDestination(
  destination: BackupDestination,
  now: number,
  staleGraceHours: number,
): Health {
  const { schedule, runtime } = destination;
  const { intervalHours } = schedule;
  const graceHours =
    staleGraceHours > 0 ? staleGraceHours : Math.max(2, intervalHours * 0.25);
  const lastSuccessMs = runtime.lastSuccessAt
    ? Date.parse(runtime.lastSuccessAt)
    : -Infinity;
  const lastErrorMs = runtime.lastErrorAt
    ? Date.parse(runtime.lastErrorAt)
    : -Infinity;
  const lastAttemptMs = runtime.lastAttemptAt
    ? Date.parse(runtime.lastAttemptAt)
    : -Infinity;
  const caption = schedule.enabled
    ? `存储类型 ${destination.type} · 每天 ${schedule.startTime} 起每 ${intervalHours} 小时（${schedule.timezone}）`
    : `存储类型 ${destination.type} · 未开启定时备份`;

  if (lastErrorMs > lastSuccessMs) {
    return {
      kind: "failed",
      alert: {
        level: "error",
        title: `${destination.name} · 备份失败`,
        lines: [
          caption,
          `上次成功：${formatTime(runtime.lastSuccessAt)}`,
          `最近尝试：${formatTime(runtime.lastAttemptAt)}`,
          ...(runtime.lastErrorMessage
            ? [`失败原因：${runtime.lastErrorMessage}`]
            : []),
        ],
      },
    };
  }

  // 主站开始重试时先清空错误，直到上传完成才更新成功时间。
  const unfinished = lastAttemptMs > lastSuccessMs;
  const cutoff = now - graceHours * HOUR;
  if (unfinished && lastAttemptMs >= cutoff) return { kind: "pending" };
  if (!schedule.enabled) return { kind: unfinished ? "pending" : "skipped" };

  if (!Number.isFinite(lastSuccessMs)) {
    return {
      kind: "never",
      alert: {
        level: "warning",
        title: `${destination.name} · 从未成功备份`,
        lines: [caption, `最近尝试：${formatTime(runtime.lastAttemptAt)}`],
      },
    };
  }

  // 宽限时间刚好结束时仍不告警，只检查严格早于截止时间的计划。
  if (
    lastSuccessMs < cutoff &&
    lastSuccessMs < lastDueSlot(schedule, cutoff - 1)
  ) {
    return {
      kind: "stale",
      alert: {
        level: "warning",
        title: `${destination.name} · 备份已过期`,
        lines: [
          caption,
          `上次成功：${formatTime(runtime.lastSuccessAt)}${hoursAgo(runtime.lastSuccessAt, now)}`,
          `计划时间已过 ${graceHours} 小时，仍未成功备份`,
        ],
      },
    };
  }
  return { kind: unfinished ? "pending" : "ok" };
}
