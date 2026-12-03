// 报告组装：把引擎结果渲染为中文可读报告；JSON 结构由引擎结果直接序列化。
import { toIso } from "./time.mjs";

export const REASON_LABELS = {
  power_outage: "电源中断",
  in_maintenance: "设备维修中",
  maintenance_overdue: "维护周期逾期",
  consumable_expired: "耗材超过适用期限",
  self_test_missing: "缺少浓度自检",
  self_test_failed: "浓度自检不合格",
  self_test_expired: "浓度自检已过期",
  setting_unconfirmed: "设置未经确认",
  setting_out_of_plan: "确认设置超出氧疗计划",
  meter_epoch_mismatch: "计量代次错配",
  no_active_plan: "无有效氧疗计划",
  not_bound: "设备未绑定患者",
  meter_regression: "小时表读数倒退",
  meter_reset_without_epoch: "计量复位未声明新代次",
  epoch_mismatch: "事件计量代次错配",
  epoch_reused: "计量代次被重复使用",
};

export function reasonLabel(reason) {
  const [base] = reason.split(":");
  return REASON_LABELS[base] ?? REASON_LABELS[reason] ?? reason;
}

function fmtTime(ms) {
  if (ms == null || !Number.isFinite(ms)) return "未结束";
  return toIso(ms);
}

function fmtMinutes(minutes) {
  return `${Math.round(minutes * 10) / 10} 分钟`;
}

export function renderTextReport(result) {
  const lines = [];
  lines.push(`# 氧疗服务履约报告：${result.caseId}`);
  lines.push(`截至时间：${fmtTime(result.asOf)}`);
  lines.push("");

  lines.push("## 1. 实际治疗证据");
  for (const evidence of result.evidence) {
    lines.push(
      `患者 ${evidence.patientId}｜窗口 ${fmtTime(evidence.window.start)} ~ ${fmtTime(evidence.window.end)}`,
    );
    lines.push(
      `- 设备上报用机合计 ${fmtMinutes(evidence.rawMinutes)}，有效治疗 ${evidence.qualifiedHours} 小时，跨机重叠去重 ${fmtMinutes(evidence.overlapMinutes)}`,
    );
    for (const item of evidence.perDevice) {
      lines.push(
        `  - 设备 ${item.deviceId}（${item.kind}）：上报 ${fmtMinutes(item.rawMinutes)}，有效 ${fmtMinutes(item.qualifiedMinutes)}，排除 ${fmtMinutes(item.exclusionMinutes)}`,
      );
    }
    for (const interval of evidence.overlapIntervals) {
      lines.push(
        `  - 重叠区间 ${fmtTime(interval.start)} ~ ${fmtTime(interval.end)} 仅计一次，来源：${interval.deviceIds.join("、")}`,
      );
    }
    if (!evidence.exclusions.length) {
      lines.push("  - 无被排除的用机片段");
    }
    for (const exclusion of evidence.exclusions) {
      lines.push(
        `  - 排除 ${fmtTime(exclusion.start)} ~ ${fmtTime(exclusion.end)}（${fmtMinutes(exclusion.minutes)}，${exclusion.reasons
          .map(reasonLabel)
          .join("、")}，设备 ${exclusion.deviceId}）`,
      );
    }
    for (const diff of evidence.settingDiffs) {
      lines.push(
        `  - 设置差异 ${fmtTime(diff.at)}：上报 流量${diff.reported.flowLpm}L/浓度${diff.reported.concentrationPct}%，确认 ${
          diff.confirmed ? `流量${diff.confirmed.flowLpm}L/浓度${diff.confirmed.concentrationPct}%` : "无"
        }，状态 ${diff.status}，是否在计划内 ${diff.withinPlan == null ? "无计划" : diff.withinPlan ? "是" : "否"}`,
      );
    }
  }
  lines.push("");

  lines.push("## 2. 设备设置差异与连续性缺口");
  const allDiffs = result.evidence.flatMap((evidence) => evidence.settingDiffs);
  if (!allDiffs.length) lines.push("- 窗口内无设置上报差异");
  if (result.planGaps.length) {
    for (const gap of result.planGaps) {
      for (const interval of gap.gaps) {
        lines.push(`- 患者 ${gap.patientId} 在 ${fmtTime(interval.start)} ~ ${fmtTime(interval.end)} 无氧疗计划覆盖`);
      }
    }
  } else {
    lines.push("- 结算窗口内氧疗计划连续覆盖");
  }
  for (const gap of result.continuityGaps) {
    lines.push(
      `- 换机 ${gap.replacementId}（${gap.oldDeviceId} -> ${gap.newDeviceId}）：过渡 ${fmtTime(
        gap.transitionWindow.start,
      )} ~ ${fmtTime(gap.transitionWindow.end)}，连续性缺口 ${fmtMinutes(gap.gapMinutes)}，备用机覆盖 ${
        gap.backupCovered ? "是" : "否"
      }，待办阶段 ${gap.pendingStages.length ? gap.pendingStages.join("、") : "无"}`,
    );
  }
  lines.push("");

  lines.push("## 3. 服务履约与窗口结算");
  for (const settlement of result.settlements) {
    lines.push(
      `- 窗口 ${settlement.windowId}（患者 ${settlement.patientId}）：处方 ${settlement.prescribedHours ?? "未设定"}h，上报 ${settlement.rawHours}h，有效 ${settlement.qualifiedHours}h，依从性 ${
        settlement.adherencePct == null ? "无法计算" : `${settlement.adherencePct}%`
      }，计费 ${settlement.cappedBillableHours}h（处方上限），应结算 ${settlement.billableAmount} ${settlement.currency}（按有效小时，不含重叠），状态 ${
        settlement.settled ? `已结算（${settlement.settledAt}）` : "待结算"
      }`,
    );
  }
  lines.push("- 未关闭报警：" + (result.board.openAlarms.length ? "" : "无"));
  for (const alarm of result.board.openAlarms) {
    lines.push(
      `  - 设备 ${alarm.deviceId}，代码 ${alarm.code}，发生 ${fmtTime(alarm.raisedAt)}${alarm.mutedAt ? "，已静音未清除" : ""}`,
    );
  }
  lines.push("- 保养到期：" + (result.board.maintenanceDue.length ? "" : "无"));
  for (const item of result.board.maintenanceDue) {
    lines.push(`  - 设备 ${item.deviceId} 自 ${fmtTime(item.overdueSince)} 起逾期`);
  }
  lines.push("- 随访：");
  for (const followUp of result.board.followUps) {
    const label = { done: "已完成", overdue: "已逾期", scheduled: "已排期" }[followUp.status];
    lines.push(`  - ${followUp.followUpId}（患者 ${followUp.patientId}）：${label}，应于 ${fmtTime(followUp.dueAt)}`);
  }
  for (const risk of result.board.selfTestRisks) {
    lines.push(
      `- 自检风险：患者 ${risk.patientId} 设备 ${risk.deviceId} 自 ${fmtTime(risk.failedAt)} 起 ${reasonLabel(
        "self_test_failed",
      )}（${risk.risk}），影响计划 ${risk.planIds.join("、") || "无"}，${risk.resolvedAt ? `已于 ${fmtTime(risk.resolvedAt)} 复检通过` : "尚未解除"}`,
    );
  }
  lines.push("");

  lines.push("## 4. 数据质量与维修资格");
  if (!result.anomalies.length && !result.lateArrivals.length) lines.push("- 无数据质量异常");
  for (const anomaly of result.anomalies) {
    lines.push(`- ${reasonLabel(anomaly.code) ?? anomaly.code}：${anomaly.message ?? anomaly.envelopeId ?? anomaly.messageId ?? JSON.stringify(anomaly)}`);
  }
  for (const item of result.lateArrivals) {
    lines.push(`- 延迟上传：事件 ${item.envelopeId}（设备 ${item.deviceId ?? "—"}，${item.operation}）延迟 ${item.delayMinutes} 分钟到达，已按观察时间归位`);
  }
  for (const anomaly of result.board.repairAnomalies) {
    lines.push(
      `- 维修完成未恢复资格：设备 ${anomaly.deviceId} 于 ${fmtTime(anomaly.at)} 修竣，但患者 ${
        anomaly.patientId
      } 仍因 ${reasonLabel(`suspended:${anomaly.suspendedReason}`)} 暂停，需显式办理恢复`,
    );
  }
  lines.push("- 排除原因汇总：");
  if (!result.excludedReasons.length) lines.push("  - 无");
  for (const item of result.excludedReasons) {
    lines.push(`  - ${reasonLabel(item.reason)}：${item.count} 段，合计 ${fmtMinutes(item.minutes)}`);
  }
  lines.push("");

  lines.push("## 5. 可执行的下一步");
  if (!result.nextActions.length) lines.push("- 当前无待办动作");
  for (const action of result.nextActions) {
    lines.push(`- [P${action.priority}] ${action.message}`);
    if (action.refs.alternative) {
      lines.push(
        `  - 替代安排：${
          action.refs.alternative.ready
            ? `可启用备用设备 ${action.refs.alternative.deviceId}（${action.refs.alternative.kind}）`
            : action.refs.alternative.note
        }`,
      );
    }
  }
  return lines.join("\n");
}
