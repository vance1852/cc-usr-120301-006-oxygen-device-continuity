// 案例编排引擎：构建全部索引，逐患者计算治疗证据、结算、连续性、履约看板和下一步。
import { parseTime, toIso } from "./time.mjs";
import { checkCase } from "./case-schema.mjs";
import { EventStore } from "./event-store.mjs";
import { buildDeviceTimeline } from "./device-timeline.mjs";
import { buildBindingIndex, buildConsumableIndex, buildEligibilityLedger } from "./eligibility.mjs";
import { buildPlanIndex, planGaps } from "./plan.mjs";
import { evaluatePatientEvidence } from "./evidence.mjs";
import { buildReplacements, buildBackupIntervals, continuityGaps } from "./replacement.mjs";
import { settleWindow, serviceBoard } from "./fulfillment.mjs";
import { buildNextActions } from "./next-actions.mjs";

export function runCase(caseData) {
  const errors = checkCase(caseData);
  if (errors.length) {
    const error = new Error(`案例结构校验失败：\n- ${errors.join("\n- ")}`);
    error.validationErrors = errors;
    throw error;
  }
  const asOf = parseTime(caseData.asOf);
  // asOf 之后才接收到的消息对全部派生结果不可见（离线设备尚未补传的事实不能提前入账）。
  const events = new EventStore(caseData.events, { asOf: caseData.asOf });

  const timelines = new Map();
  for (const device of caseData.devices) {
    timelines.set(device.deviceId, buildDeviceTimeline(device, events.byDevice(device.deviceId)));
  }

  const indexes = {
    events,
    timelines,
    bindingIndex: buildBindingIndex(caseData.bindings),
    consumableIndex: buildConsumableIndex(caseData.consumables, events.all()),
    ledger: buildEligibilityLedger(events.all()),
    planIndex: buildPlanIndex(caseData.plans),
  };

  const evidenceByWindow = new Map();
  const evidenceReports = [];
  for (const patient of caseData.patients) {
    const windows = caseData.windows.filter((window) => window.patientId === patient.patientId);
    for (const window of windows) {
      const evidence = evaluatePatientEvidence(caseData, indexes, patient.patientId, window);
      evidenceByWindow.set(window.windowId, evidence);
      evidenceReports.push(evidence);
    }
  }

  indexes.replacements = buildReplacements(events.visible());
  const backupIntervalsByPatient = buildBackupIntervals(events.visible());
  // 同一患者可能有多个结算窗口，连续性判断需要该患者全部窗口的有效证据并集。
  const evidenceByPatient = new Map();
  for (const report of evidenceReports) {
    if (!evidenceByPatient.has(report.patientId)) {
      evidenceByPatient.set(report.patientId, { qualifiedIntervals: [] });
    }
    evidenceByPatient.get(report.patientId).qualifiedIntervals.push(...report.qualifiedIntervals);
  }
  indexes.continuityGaps = continuityGaps(indexes.replacements, evidenceByPatient, backupIntervalsByPatient);

  indexes.settlements = caseData.windows.map((window) => {
    const evidence = evidenceByWindow.get(window.windowId);
    return settleWindow(caseData, indexes, evidence, window);
  });

  const board = serviceBoard(caseData, indexes, asOf);
  const nextActions = buildNextActions(caseData, indexes, board, asOf);

  const anomalies = [];
  for (const timeline of timelines.values()) anomalies.push(...timeline.anomalies);
  for (const duplicate of events.duplicates) {
    anomalies.push({
      code: duplicate.sameDevice ? "duplicate_message" : "duplicate_message_cross_device",
      messageId: duplicate.messageId,
      keptEnvelopeId: duplicate.keptEnvelopeId,
      duplicateEnvelopeId: duplicate.duplicateEnvelopeId,
    });
  }

  const planGapReport = [];
  for (const window of caseData.windows) {
    const gaps = planGaps(indexes.planIndex, window.patientId, {
      start: Date.parse(window.startAt),
      end: Date.parse(window.endAt),
    });
    if (gaps.length) planGapReport.push({ windowId: window.windowId, patientId: window.patientId, gaps });
  }

  return {
    caseId: caseData.caseId,
    asOf,
    patients: caseData.patients,
    devices: caseData.devices,
    evidence: evidenceReports,
    settlements: indexes.settlements,
    continuityGaps: indexes.continuityGaps,
    planGaps: planGapReport,
    board,
    nextActions,
    anomalies,
    lateArrivals: events.lateArrivals(),
    excludedReasons: summarizeExclusions(evidenceReports),
    generatedAt: toIso(asOf),
  };
}

function summarizeExclusions(evidenceReports) {
  const counts = new Map();
  for (const report of evidenceReports) {
    for (const exclusion of report.exclusions) {
      for (const reason of exclusion.reasons) {
        const current = counts.get(reason) ?? { count: 0, minutes: 0 };
        current.count += 1;
        current.minutes = Math.round((current.minutes + exclusion.minutes) * 100) / 100;
        counts.set(reason, current);
      }
    }
  }
  return [...counts.entries()]
    .map(([reason, value]) => ({ reason, ...value }))
    .sort((a, b) => b.minutes - a.minutes);
}
