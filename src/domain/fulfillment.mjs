// 服务履约与窗口结算：按有效治疗证据（而不是在线时长）计费，并跟踪随访、报警、保养、耗材履约。
import { MINUTE_MS, toIso } from "./time.mjs";
import { inMaintenanceAt, maintenanceOverdueAt } from "./device-timeline.mjs";
import { ledgerSuspendedAt } from "./eligibility.mjs";

function openAlarms(events, asOf) {
  const byDevice = new Map();
  for (const event of events) {
    if (!["alarm_raised", "alarm_muted", "alarm_cleared"].includes(event.operation)) continue;
    if (event.observedAt > asOf) continue;
    const key = event.deviceId;
    if (event.operation === "alarm_raised") {
      byDevice.set(key, {
        deviceId: event.deviceId,
        raisedAt: event.observedAt,
        mutedAt: null,
        clearedAt: null,
        code: event.payload.alarmCode ?? "generic",
        envelopeId: event.envelopeId,
      });
    } else if (byDevice.has(key)) {
      const alarm = byDevice.get(key);
      if (event.operation === "alarm_muted" && !alarm.mutedAt) alarm.mutedAt = event.observedAt;
      if (event.operation === "alarm_cleared") {
        alarm.clearedAt = event.observedAt;
        byDevice.delete(key);
      }
    }
  }
  return [...byDevice.values()];
}

export function settleWindow(caseData, indexes, evidence, window) {
  const settledEvent = indexes.events
    .byPatient(window.patientId)
    .find((event) => event.operation === "window_settled" && event.payload.windowId === window.windowId);

  const prescribedHours = window.prescribedHours ?? null;
  const qualifiedHours = evidence.qualifiedHours;
  const adherencePct =
    prescribedHours && prescribedHours > 0
      ? Math.round((qualifiedHours / prescribedHours) * 1000) / 10
      : null;

  const ratePerHour = window.ratePerHour ?? caseData.ratePerHour ?? 0;
  const billableHours = window.includeOverlap
    ? Math.round((evidence.qualifiedMinutes / 60) * 100) / 100
    : qualifiedHours;
  // 结算受处方小时上限约束：超出处方的有效治疗仍保留为证据，但不重复计费。
  const cappedHours = prescribedHours ? Math.min(billableHours, prescribedHours) : billableHours;
  const billableAmount = Math.round(cappedHours * ratePerHour * 100) / 100;

  return {
    windowId: window.windowId,
    patientId: window.patientId,
    startAt: window.startAt,
    endAt: window.endAt,
    prescribedHours,
    rawHours: Math.round((evidence.rawMinutes / 60) * 100) / 100,
    qualifiedHours,
    cappedBillableHours: Math.round(cappedHours * 100) / 100,
    excludedHours: Math.round((evidence.exclusions.reduce((total, item) => total + item.minutes, 0) / 60) * 100) / 100,
    overlapDedupedHours: Math.round((evidence.overlapMinutes / 60) * 100) / 100,
    adherencePct,
    ratePerHour,
    billableHours,
    billableAmount,
    currency: window.currency ?? caseData.currency ?? "CNY",
    settled: Boolean(settledEvent),
    settledAt: settledEvent ? toIso(settledEvent.observedAt) : null,
  };
}

export function followUpStatus(caseData, events, asOf) {
  const done = new Map();
  for (const event of events) {
    if (event.operation !== "follow_up_recorded") continue;
    done.set(event.payload.followUpId, {
      at: event.observedAt,
      actorId: event.reportedBy,
      summary: event.payload.summary ?? "",
    });
  }
  return (caseData.followUps ?? []).map((followUp) => {
    const dueAt = Date.parse(followUp.dueAt);
    const record = done.get(followUp.followUpId);
    return {
      followUpId: followUp.followUpId,
      patientId: followUp.patientId,
      dueAt,
      status: record ? "done" : dueAt < asOf ? "overdue" : "scheduled",
      completedAt: record ? record.at : null,
      summary: record?.summary ?? null,
    };
  });
}

// 维修完成但患者资格仍被暂停的异常：维修不自动恢复用机资格。
export function repairEligibilityAnomalies(caseData, indexes, asOf) {
  const anomalies = [];
  for (const event of indexes.events.visible()) {
    if (event.operation !== "maintenance_completed" || event.observedAt > asOf) continue;
    const patientId = event.payload.patientId;
    const deviceId = event.deviceId;
    if (!patientId) continue;
    const suspended = ledgerSuspendedAt(indexes.ledger, patientId, deviceId, Math.min(asOf, event.observedAt + 1));
    if (suspended) {
      anomalies.push({
        code: "repaired_but_still_suspended",
        patientId,
        deviceId,
        envelopeId: event.envelopeId,
        at: event.observedAt,
        suspendedReason: suspended.reason,
      });
    }
  }
  return anomalies;
}

// 自检失败影响的计划范围（失败时刻到下一次通过之间与计划片段的交集）。
export function selfTestRiskImpact(indexes, caseData, asOf) {
  const impacts = [];
  for (const device of caseData.devices) {
    const timeline = indexes.timelines.get(device.deviceId);
    const failed = timeline.selfTests.filter((test) => !test.pass);
    for (const fail of failed) {
      if (fail.at > asOf) continue;
      const nextPass = timeline.selfTests.find((test) => test.at > fail.at && test.pass);
      const riskEnd = nextPass ? nextPass.at : asOf;
      const bindings = (caseData.bindings ?? []).filter(
        (binding) =>
          binding.deviceId === device.deviceId &&
          Date.parse(binding.startAt) < riskEnd &&
          (!binding.endAt || Date.parse(binding.endAt) > fail.at),
      );
      for (const binding of bindings) {
        const segments = (indexes.planIndex.get(binding.patientId) ?? []).filter(
          (segment) => segment.end > fail.at && segment.start < riskEnd,
        );
        const affectedRanges = segments.map((segment) => ({
          start: Math.max(segment.start, fail.at),
          end: Math.min(segment.end, riskEnd),
        }));
        impacts.push({
          patientId: binding.patientId,
          deviceId: device.deviceId,
          failedAt: fail.at,
          resolvedAt: nextPass ? nextPass.at : null,
          risk: fail.risk,
          affectedPlanRanges: affectedRanges,
          planIds: [...new Set(segments.map((segment) => segment.planId))],
        });
      }
    }
  }
  return impacts;
}

export function serviceBoard(caseData, indexes, asOf) {
  const visible = indexes.events.visible().filter((event) => event.observedAt <= asOf);
  return {
    asOf,
    openAlarms: openAlarms(visible, asOf),
    maintenanceDue: caseData.devices
      .map((device) => {
        const overdueAt = maintenanceOverdueAt(device, asOf, indexes.timelines.get(device.deviceId));
        if (!overdueAt || inMaintenanceAt(indexes.timelines.get(device.deviceId), asOf)) return null;
        return { deviceId: device.deviceId, kind: device.kind, overdueSince: overdueAt };
      })
      .filter(Boolean),
    consumables: (caseData.consumables ?? [])
      .filter((item) => {
        if (Date.parse(item.expireAt) > asOf) return false;
        // 同设备已安装适用期覆盖当前时刻的新耗材时，不再提示旧耗材。
        const replaced = (caseData.consumables ?? []).some(
          (other) =>
            other.deviceId === item.deviceId &&
            other.consumableId !== item.consumableId &&
            Date.parse(other.installedAt) <= asOf &&
            Date.parse(other.expireAt) > asOf,
        );
        const replacedByEvent = visible.some(
          (event) =>
            event.operation === "consumable_installed" &&
            event.deviceId === item.deviceId &&
            Date.parse(event.payload.expireAt) > asOf,
        );
        return !replaced && !replacedByEvent;
      })
      .map((item) => ({
        consumableId: item.consumableId,
        deviceId: item.deviceId,
        expireAt: Date.parse(item.expireAt),
      })),
    followUps: followUpStatus(caseData, visible, asOf),
    repairAnomalies: repairEligibilityAnomalies(caseData, indexes, asOf),
    selfTestRisks: selfTestRiskImpact(indexes, caseData, asOf),
  };
}
