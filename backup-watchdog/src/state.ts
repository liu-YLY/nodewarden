import { DEFAULT_COOLDOWN_HOURS, UNREACHABLE_KEY } from "./config";
import type { BackupDestination, Env, NotifyState } from "./types";

const STATE_KEY = "watchdog:alerts:v2";

interface Snapshot {
  unreachable?: NotifyState;
  // 未成功读取过设置时，尚无法按 ID 导入旧状态。
  destinations?: Record<string, NotifyState>;
}

async function readLegacy(
  env: Env,
  key: string,
): Promise<NotifyState | undefined> {
  const raw = await env.STATE.get(key);
  if (!raw) return;
  try {
    const value = JSON.parse(raw) as NotifyState;
    if (value.kind !== "ok") return value;
  } catch {
    // 沿用旧版处理，忽略无法解析的单条状态。
  }
}

export async function readSnapshot(env: Env): Promise<Snapshot> {
  const raw = await env.STATE.get(STATE_KEY);
  if (raw) return JSON.parse(raw);
  return { unreachable: await readLegacy(env, UNREACHABLE_KEY) };
}

export async function importDestinations(
  env: Env,
  destinations: BackupDestination[],
) {
  const states: Record<string, NotifyState> = {};
  await Promise.all(
    destinations.map(async ({ id }) => {
      const key = `dest:${id}`;
      const previous = await readLegacy(env, key);
      if (previous) states[key] = previous;
    }),
  );
  return states;
}

export function writeSnapshot(env: Env, snapshot: Snapshot): Promise<void> {
  return env.STATE.put(STATE_KEY, JSON.stringify(snapshot));
}

export function cooldownMs(env: Env): number {
  const hours = Number(env.COOLDOWN_HOURS);
  return (
    (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_COOLDOWN_HOURS) *
    3600_000
  );
}
