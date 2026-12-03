// 换机办理：旧机回收/离线、新机交付、自检、设置确认的生命周期，以及治疗连续性缺口。
import { MINUTE_MS } from "./time.mjs";

export function buildReplacements(events) {
  const replacements = new Map();
  const started = events.filter((event) => event.operation === "replacement_started");

  for (const start of started) {
    const replacementId = start.payload.replacementId;
    const record = {
      replacementId,
      patientId: start.payload.patientId,
      oldDeviceId: start.payload.oldDeviceId,
      newDeviceId: start.payload.newDeviceId,
      startedAt: start.observedAt,
      deliveredAt: null,
      selfTestedAt: null,
      confirmedAt: null,
      backupCovered: false,
      pendingStages: ["delivered", "self_tested", "confirmed"],
    };
    replacements.set(replacementId, record);
  }

  for (const event of events) {
    const replacementId = event.payload?.replacementId;
    if (!replacementId || !replacements.has(replacementId)) continue;
    const record = replacements.get(replacementId);
    if (event.operation === "replacement_delivered" && event.deviceId === record.newDeviceId) {
      record.deliveredAt = event.observedAt;
    } else if (event.operation === "replacement_self_tested" && event.deviceId === record.newDeviceId) {
      record.selfTestedAt = event.observedAt;
    } else if (event.operation === "replacement_confirmed" && event.deviceId === record.newDeviceId) {
      record.confirmedAt = event.observedAt;
    } else if (event.operation === "backup_activated") {
      record.backupCovered = true;
    }
  }

  for (const record of replacements.values()) {
    record.pendingStages = [
      record.deliveredAt ? null : "delivered",
      record.selfTestedAt ? null : "self_tested",
      record.confirmedAt ? null : "confirmed",
    ].filter(Boolean);
    record.completedAt = record.confirmedAt;
  }
  return [...replacements.values()].sort((a, b) => a.startedAt - b.startedAt);
}

// 换机过渡期 = 启动换机到新机完成设置确认之间；结合用机证据判断是否出现连续性缺口。
export function continuityGaps(replacements, evidenceByPatient, backupIntervalsByPatient) {
  const gaps = [];
  for (const replacement of replacements) {
    const window = {
      start: replacement.startedAt,
      end: replacement.confirmedAt ?? replacement.selfTestedAt ?? replacement.deliveredAt ?? replacement.startedAt,
    };
    if (window.end <= window.start) continue;
    const evidence = evidenceByPatient.get(replacement.patientId);
    const covered = evidence
      ? evidence.qualifiedIntervals.filter((interval) => interval.end > window.start && interval.start < window.end)
      : [];
    const backup = backupIntervalsByPatient.get(replacement.patientId) ?? [];
    const backupCover = backup.filter((interval) => interval.end > window.start && interval.start < window.end);

    const points = new Set([window.start, window.end]);
    for (const interval of [...covered, ...backupCover]) {
      points.add(Math.max(interval.start, window.start));
      points.add(Math.min(interval.end, window.end));
    }
    const sorted = [...points].sort((a, b) => a - b);
    const uncovered = [];
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const start = sorted[i];
      const end = sorted[i + 1];
      const isCovered =
        covered.some((interval) => interval.start <= start && interval.end >= end) ||
        backupCover.some((interval) => interval.start <= start && interval.end >= end);
      if (!isCovered) uncovered.push({ start, end });
    }
    gaps.push({
      replacementId: replacement.replacementId,
      patientId: replacement.patientId,
      oldDeviceId: replacement.oldDeviceId,
      newDeviceId: replacement.newDeviceId,
      transitionWindow: window,
      gapMinutes: uncovered.reduce((total, interval) => total + (interval.end - interval.start) / MINUTE_MS, 0),
      uncovered,
      backupCovered: backupCover.length > 0 || replacement.backupCovered,
      pendingStages: replacement.pendingStages,
    });
  }
  return gaps;
}

// 备用机启用/停用区间（按患者）。
export function buildBackupIntervals(events) {
  const byPatient = new Map();
  const open = new Map();
  for (const event of events) {
    if (event.operation !== "backup_activated" && event.operation !== "backup_deactivated") continue;
    const patientId = event.payload.patientId;
    if (!byPatient.has(patientId)) byPatient.set(patientId, []);
    if (event.operation === "backup_activated") {
      open.set(patientId, { start: event.observedAt, deviceId: event.deviceId });
    } else if (open.has(patientId)) {
      const started = open.get(patientId);
      byPatient.get(patientId).push({ ...started, end: event.observedAt });
      open.delete(patientId);
    }
  }
  for (const [patientId, started] of open) {
    byPatient.get(patientId).push({ ...started, end: Number.POSITIVE_INFINITY });
  }
  return byPatient;
}
