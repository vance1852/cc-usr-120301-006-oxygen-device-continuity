// 患者-设备资格：绑定区间、耗材适用期、显式资格台账（暂停/恢复）。
// 维修完成只是设备事件，不会自动恢复患者用机资格，恢复必须来自 eligibility_restored。
import { parseTime, latestAt } from "./time.mjs";
import {
  inMaintenanceAt,
  maintenanceOverdueAt,
  selfTestValidAt,
  effectiveSettingAt,
} from "./device-timeline.mjs";

export function buildBindingIndex(bindings) {
  const index = new Map();
  for (const binding of bindings ?? []) {
    const interval = {
      start: parseTime(binding.startAt),
      end: binding.endAt ? parseTime(binding.endAt) : Number.POSITIVE_INFINITY,
      role: binding.role ?? "primary",
    };
    const key = `${binding.patientId}|${binding.deviceId}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(interval);
  }
  return index;
}

export function boundAt(bindingIndex, patientId, deviceId, time) {
  const intervals = bindingIndex.get(`${patientId}|${deviceId}`) ?? [];
  return intervals.some((interval) => interval.start <= time && time < interval.end);
}

export function buildConsumableIndex(consumables, events) {
  const index = new Map();
  const add = (deviceId, item) => {
    if (!index.has(deviceId)) index.set(deviceId, []);
    index.get(deviceId).push(item);
  };
  for (const item of consumables ?? []) {
    add(item.deviceId, {
      start: parseTime(item.installedAt),
      end: parseTime(item.expireAt),
      consumableId: item.consumableId,
      kind: item.kind ?? "filter",
    });
  }
  for (const event of events) {
    if (event.operation === "consumable_installed") {
      add(event.deviceId, {
        start: event.observedAt,
        end: parseTime(event.payload.expireAt),
        consumableId: event.payload.consumableId,
        kind: event.payload.kind ?? "filter",
      });
    }
  }
  return index;
}

export function consumableValidAt(consumableIndex, device, time) {
  const records = consumableIndex.get(device.deviceId) ?? [];
  if (device.requiresConsumable === false) return { ok: true, reason: null };
  if (!records.length) return { ok: true, reason: null }; // 未登记耗材的设备不做耗材门控
  const active = records.some((item) => item.start <= time && time < item.end);
  return active ? { ok: true, reason: null } : { ok: false, reason: "consumable_expired" };
}

export function buildEligibilityLedger(events) {
  // key: patientId|deviceId -> 按时间排序的暂停/恢复条目
  const ledger = new Map();
  for (const event of events) {
    if (event.operation !== "eligibility_suspended" && event.operation !== "eligibility_restored") continue;
    const { patientId, deviceId } = event.payload;
    const key = `${patientId}|${deviceId}`;
    if (!ledger.has(key)) ledger.set(key, []);
    ledger.get(key).push({
      at: event.observedAt,
      suspended: event.operation === "eligibility_suspended",
      reason: event.payload.reason ?? "manual",
      envelopeId: event.envelopeId,
    });
  }
  return ledger;
}

export function ledgerSuspendedAt(ledger, patientId, deviceId, time) {
  const entries = ledger.get(`${patientId}|${deviceId}`) ?? [];
  const latest = latestAt(entries, time);
  return latest && latest.suspended ? latest : null;
}

// 综合判断某时刻患者在某台设备上的用机资格。返回 { eligible, reasons[] }。
export function evaluateEligibility(context, time) {
  const { patientId, device, timeline, bindingIndex, consumableIndex, ledger } = context;
  const reasons = [];
  if (!boundAt(bindingIndex, patientId, device.deviceId, time)) reasons.push("not_bound");

  const suspended = ledgerSuspendedAt(ledger, patientId, device.deviceId, time);
  if (suspended) reasons.push(`suspended:${suspended.reason}`);

  if (inMaintenanceAt(timeline, time)) reasons.push("in_maintenance");
  const overdueAt = maintenanceOverdueAt(device, time, timeline);
  if (overdueAt) reasons.push("maintenance_overdue");

  const selfTest = selfTestValidAt(timeline, device, time);
  if (!selfTest.ok) reasons.push(selfTest.reason);

  if (!effectiveSettingAt(timeline, time)) reasons.push("setting_unconfirmed");

  const consumable = consumableValidAt(consumableIndex, device, time);
  if (!consumable.ok) reasons.push(consumable.reason);

  return { eligible: reasons.length === 0, reasons };
}

export function consumableGaps(consumableIndex, device, window) {
  // 返回窗口内耗材失效区间（只对登记过耗材的设备）。
  const records = consumableIndex.get(device.deviceId) ?? [];
  if (!records.length) return [];
  const covered = records
    .filter((item) => item.end > window.start && item.start < window.end)
    .map((item) => ({ start: Math.max(item.start, window.start), end: Math.min(item.end, window.end) }));
  const gaps = [];
  let cursor = window.start;
  for (const item of covered.sort((a, b) => a.start - b.start)) {
    if (item.start > cursor) gaps.push({ start: cursor, end: item.start });
    cursor = Math.max(cursor, item.end);
  }
  if (cursor < window.end) gaps.push({ start: cursor, end: window.end });
  return gaps.filter((item) => item.end > item.start);
}
