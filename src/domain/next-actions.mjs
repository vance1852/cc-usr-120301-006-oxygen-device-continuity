// 可执行的下一步：根据截至 asOf 的事实，给出按优先级排序的动作建议（纯派生，不改变状态）。
import { toIso } from "./time.mjs";
import { selfTestValidAt, effectiveSettingAt, isOnlineAt } from "./device-timeline.mjs";
import { boundAt, ledgerSuspendedAt } from "./eligibility.mjs";

export function buildNextActions(caseData, indexes, board, asOf) {
  const actions = [];
  const add = (priority, code, message, refs = {}) => actions.push({ priority, code, message, refs });

  for (const alarm of board.openAlarms) {
    if (alarm.mutedAt && !alarm.clearedAt) {
      add(1, "alarm_muted_uncleared", `设备 ${alarm.deviceId} 报警已静音但未清除（${alarm.code}），需现场确认`, {
        deviceId: alarm.deviceId,
        raisedAt: toIso(alarm.raisedAt),
      });
    } else {
      add(1, "alarm_open", `设备 ${alarm.deviceId} 存在未处理报警（${alarm.code}），需立即派单`, {
        deviceId: alarm.deviceId,
        raisedAt: toIso(alarm.raisedAt),
      });
    }
  }

  for (const risk of board.selfTestRisks.filter((item) => item.resolvedAt == null)) {
    const device = caseData.devices.find((item) => item.deviceId === risk.deviceId);
    const alternative = suggestAlternative(caseData, indexes, risk.patientId, risk.deviceId, asOf);
    add(1, "self_test_risk", `设备 ${risk.deviceId} 自检风险 ${risk.risk} 未解除，计划范围受影响，需安排复检或备用机`, {
      patientId: risk.patientId,
      deviceId: risk.deviceId,
      failedAt: toIso(risk.failedAt),
      affectedPlanIds: risk.planIds,
      alternative,
    });
  }

  for (const anomaly of board.repairAnomalies) {
    add(1, "eligibility_requires_restore", `设备 ${anomaly.deviceId} 维修已完成，但患者 ${anomaly.patientId} 资格仍暂停（${anomaly.suspendedReason}），需复检合格后显式恢复`, {
      patientId: anomaly.patientId,
      deviceId: anomaly.deviceId,
    });
  }

  for (const followUp of board.followUps.filter((item) => item.status === "overdue")) {
    add(2, "follow_up_overdue", `患者 ${followUp.patientId} 的随访 ${followUp.followUpId} 已逾期`, {
      followUpId: followUp.followUpId,
      dueAt: toIso(followUp.dueAt),
    });
  }

  for (const item of board.maintenanceDue) {
    add(2, "maintenance_due", `设备 ${item.deviceId} 已超过维护周期，保养完成前不计治疗证据`, {
      deviceId: item.deviceId,
      overdueSince: toIso(item.overdueSince),
    });
  }

  for (const item of board.consumables) {
    add(2, "consumable_expired", `设备 ${item.deviceId} 的耗材 ${item.consumableId} 已过适用期限`, {
      deviceId: item.deviceId,
      consumableId: item.consumableId,
      expireAt: toIso(item.expireAt),
    });
  }

  for (const device of caseData.devices) {
    const timeline = indexes.timelines.get(device.deviceId);
    if (!isOnlineAt(timeline, asOf)) {
      add(3, "device_offline", `设备 ${device.deviceId} 当前离线，待恢复连接后核对缓存补传片段`, { deviceId: device.deviceId });
    }
    const patients = (caseData.bindings ?? [])
      .filter((binding) => binding.deviceId === device.deviceId)
      .map((binding) => binding.patientId);
    for (const patientId of new Set(patients)) {
      if (!boundAt(indexes.bindingIndex, patientId, device.deviceId, asOf)) continue;
      const selfTest = selfTestValidAt(timeline, device, asOf);
      if (!selfTest.ok && !board.selfTestRisks.some((risk) => risk.deviceId === device.deviceId && risk.resolvedAt == null)) {
        add(2, "self_test_due", `设备 ${device.deviceId} 自检状态 ${selfTest.reason}，需安排浓度自检`, {
          patientId,
          deviceId: device.deviceId,
        });
      }
      if (!effectiveSettingAt(timeline, asOf)) {
        add(2, "setting_confirmation_due", `设备 ${device.deviceId} 缺少已确认设置，现场确认前上报设置不生效`, {
          patientId,
          deviceId: device.deviceId,
        });
      }
      const suspended = ledgerSuspendedAt(indexes.ledger, patientId, device.deviceId, asOf);
      if (suspended) {
        add(1, "eligibility_suspended", `患者 ${patientId} 在设备 ${device.deviceId} 上的用机资格处于暂停（${suspended.reason}）`, {
          patientId,
          deviceId: device.deviceId,
          reason: suspended.reason,
        });
      }
    }
  }

  for (const replacement of indexes.replacements) {
    if (replacement.confirmedAt) continue;
    const stage = replacement.pendingStages[0];
    const label = { delivered: "交付", self_tested: "新机自检", confirmed: "新机设置确认" }[stage] ?? stage;
    add(1, "replacement_pending", `换机 ${replacement.replacementId} 等待${label}，未完成前治疗窗口无法由新机接续`, {
      replacementId: replacement.replacementId,
      newDeviceId: replacement.newDeviceId,
      stage,
    });
  }

  for (const gap of indexes.continuityGaps.filter((item) => item.gapMinutes > 0)) {
    add(1, "continuity_gap", `换机 ${gap.replacementId} 存在 ${gap.gapMinutes} 分钟无有效治疗覆盖的连续性缺口`, {
      replacementId: gap.replacementId,
      gapMinutes: gap.gapMinutes,
      backupCovered: gap.backupCovered,
    });
  }

  for (const window of caseData.windows) {
    const settlement = indexes.settlements.find((item) => item.windowId === window.windowId);
    if (settlement && !settlement.settled && Date.parse(window.endAt) <= asOf) {
      add(3, "window_unsettled", `窗口 ${window.windowId} 已到期但未结算，可按有效治疗小时 ${settlement.qualifiedHours}h 办理`, {
        windowId: window.windowId,
        billableAmount: settlement.billableAmount,
        currency: settlement.currency,
      });
    }
  }

  const priorityRank = { 1: 1, 2: 2, 3: 3 };
  return actions.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority] || a.code.localeCompare(b.code));
}

function suggestAlternative(caseData, indexes, patientId, failedDeviceId, asOf) {
  for (const device of caseData.devices) {
    if (device.deviceId === failedDeviceId) continue;
    if (!boundAt(indexes.bindingIndex, patientId, device.deviceId, asOf)) continue;
    const timeline = indexes.timelines.get(device.deviceId);
    const selfTest = selfTestValidAt(timeline, device, asOf);
    const suspended = ledgerSuspendedAt(indexes.ledger, patientId, device.deviceId, asOf);
    if (selfTest.ok && effectiveSettingAt(timeline, asOf) && !suspended) {
      return { deviceId: device.deviceId, kind: device.kind, ready: true };
    }
  }
  return { ready: false, note: "无已绑定且自检合格的备用机，需先交付备用设备并完成自检与设置确认" };
}
