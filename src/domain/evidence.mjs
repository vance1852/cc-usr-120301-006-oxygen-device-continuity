// 治疗证据引擎：设备在线时长不等于治疗时长。
// 每个用机片段只有同时通过绑定、资格、自检、电源、设置、耗材、保养、代次等门控，才算有效治疗证据。
import {
  HOUR_MS,
  MINUTE_MS,
  intersect,
  intersectMany,
  mergeUnion,
  sumMinutes,
  slicesWithSources,
  latestAt,
} from "./time.mjs";
import {
  isOnlineAt,
  effectiveSettingAt,
  reportedSettingAt,
  selfTestValidAt,
  inMaintenanceAt,
  maintenanceOverdueAt,
  epochAt,
  usageSegments,
} from "./device-timeline.mjs";
import { boundAt, ledgerSuspendedAt, consumableGaps } from "./eligibility.mjs";
import { planAt, settingWithinPlan } from "./plan.mjs";

function stateRanges(entries, window, predicate) {
  // 把布尔状态条目展开为窗口内状态成立的区间。
  const ranges = [];
  let openStart = null;
  let active = false;
  for (const entry of entries) {
    const value = predicate(entry);
    if (value && !active) {
      openStart = Math.max(entry.at, window.start);
      active = true;
    } else if (!value && active) {
      ranges.push({ start: openStart, end: Math.min(entry.at, window.end) });
      active = false;
    }
  }
  if (active) ranges.push({ start: openStart, end: window.end });
  return ranges.filter((item) => item.end > item.start);
}

// 计算一台设备在窗口内的状态型门控阻断区间，每条保留具体 reason。
function deviceBlockers(context, window) {
  const { device, timeline } = context;
  const blocks = [];
  const push = (intervals, reason) => {
    for (const interval of intervals) blocks.push({ start: interval.start, end: interval.end, reason });
  };

  push(
    stateRanges(timeline.power, window, (entry) => !entry.powered),
    "power_outage",
  );
  push(
    stateRanges(timeline.maintenance, window, (entry) => entry.state === "started"),
    "in_maintenance",
  );
  push(consumableGaps(context.consumableIndex, device, window), "consumable_expired");

  // 保养到期：按保养完成时间轴计算每个周期的到期点，到期后到下一次保养开始之间阻断。
  const completedAts = timeline.maintenance
    .filter((entry) => entry.state === "completed")
    .map((entry) => entry.at)
    .sort((a, b) => a - b);
  const baselines = [
    device.lastMaintenanceAt ? Date.parse(device.lastMaintenanceAt) : Date.parse(device.registeredAt),
    ...completedAts,
  ].sort((a, b) => a - b);
  const intervalMs = (device.maintenanceIntervalDays ?? 0) * 86_400_000;
  if (intervalMs > 0) {
    for (const baseline of baselines) {
      const dueAt = baseline + intervalMs;
      if (dueAt >= window.end) break;
      const nextStart = timeline.maintenance.find((entry) => entry.state === "started" && entry.at >= dueAt);
      const blockEnd = nextStart ? Math.min(nextStart.at, window.end) : window.end;
      const blockStart = Math.max(dueAt, window.start);
      if (blockEnd > blockStart && !inMaintenanceAt(timeline, blockStart)) {
        blocks.push({ start: blockStart, end: blockEnd, reason: "maintenance_overdue" });
      }
    }
  }

  // 自检门控：无自检、失败自检（到下一次通过为止）、自检过期。
  let cursor = window.start;
  let guard = 0;
  while (cursor < window.end && guard < 10_000) {
    guard += 1;
    const result = selfTestValidAt(timeline, device, cursor);
    if (result.ok) {
      const validHours = device.selfTestValidHours ?? Number.POSITIVE_INFINITY;
      const nextCursor = result.test.at + validHours * HOUR_MS;
      // 下一次自检在有效期内发生时，直接跳到该时刻重新评估，避免误判为无自检。
      const nextTest = timeline.selfTests.find((test) => test.at > cursor);
      cursor = nextTest && nextTest.at < nextCursor ? nextTest.at : nextCursor;
      continue;
    }
    const blockStart = cursor;
    const nextTest = timeline.selfTests.find((test) => test.at > cursor && test.pass);
    const blockEnd = nextTest ? Math.min(nextTest.at, window.end) : window.end;
    if (blockEnd > blockStart) blocks.push({ start: blockStart, end: blockEnd, reason: result.reason });
    cursor = blockEnd;
  }

  // 设置门控：无确认设置、设备报告值与确认值不一致（未确认变更）、确认值超出计划范围。
  let settingCursor = window.start;
  guard = 0;
  while (settingCursor < window.end && guard < 10_000) {
    guard += 1;
    const confirmed = effectiveSettingAt(timeline, settingCursor);
    const reported = reportedSettingAt(timeline, settingCursor);
    let reason = null;
    if (!confirmed) reason = "setting_unconfirmed";
    else if (
      reported &&
      (reported.flowLpm !== confirmed.flowLpm || reported.concentrationPct !== confirmed.concentrationPct)
    ) {
      reason = "setting_unconfirmed";
    } else if (!settingWithinPlan(planAt(context.planIndex, context.patientId, settingCursor), confirmed)) {
      reason = "setting_out_of_plan";
    }
    const nextConfirmed = timeline.settingsConfirmed.find((entry) => entry.at > settingCursor);
    const nextReported = timeline.settingsReported.find((entry) => entry.at > settingCursor);
    const nextAt = Math.min(nextConfirmed?.at ?? window.end, nextReported?.at ?? window.end, window.end);
    if (reason) blocks.push({ start: settingCursor, end: nextAt, reason });
    settingCursor = nextAt;
  }

  return blocks.filter((block) => block.end > block.start);
}

function blockersAtTime(blockers, time) {
  return [...new Set(
    blockers.filter((block) => block.start <= time && time < block.end).map((block) => block.reason),
  )];
}

function buildSettingDiffs(context, window) {
  const { timeline, patientId } = context;
  const diffs = [];
  for (const reported of timeline.settingsReported) {
    if (reported.at < window.start || reported.at >= window.end) continue;
    // 该上报值是否最终被确认：寻找上报之后第一条确认值与之相同的确认记录。
    const matchingConfirm = timeline.settingsConfirmed.find(
      (entry) =>
        entry.at >= reported.at &&
        entry.flowLpm === reported.flowLpm &&
        entry.concentrationPct === reported.concentrationPct,
    );
    const confirmedAtReportTime = latestAt(timeline.settingsConfirmed, reported.at);
    const plan = planAt(context.planIndex, patientId, reported.at);
    const status = matchingConfirm
      ? "confirmed"
      : confirmedAtReportTime
        ? "conflicts_with_confirmed"
        : "unconfirmed";
    diffs.push({
      at: reported.at,
      envelopeId: reported.envelopeId,
      reported: { flowLpm: reported.flowLpm, concentrationPct: reported.concentrationPct },
      confirmed: confirmedAtReportTime
        ? { flowLpm: confirmedAtReportTime.flowLpm, concentrationPct: confirmedAtReportTime.concentrationPct }
        : null,
      confirmedLaterAt: matchingConfirm ? matchingConfirm.at : null,
      withinPlan: plan ? settingWithinPlan(plan, reported) : null,
      status,
    });
  }
  return diffs;
}

export function evaluatePatientEvidence(caseData, indexes, patientId, windowInput) {
  const window = { start: Date.parse(windowInput.startAt), end: Date.parse(windowInput.endAt) };
  const boundDevices = new Set(
    (caseData.bindings ?? []).filter((binding) => binding.patientId === patientId).map((binding) => binding.deviceId),
  );

  const perDevice = [];
  const qualifiedIntervals = [];
  const exclusions = [];
  const settingDiffs = [];
  let totalRawMinutes = 0;

  for (const device of caseData.devices) {
    if (!boundDevices.has(device.deviceId)) continue;
    const timeline = indexes.timelines.get(device.deviceId);
    const context = {
      patientId,
      device,
      timeline,
      bindingIndex: indexes.bindingIndex,
      bindingIntervals: indexes.bindingIndex.get(`${patientId}|${device.deviceId}`) ?? [],
      consumableIndex: indexes.consumableIndex,
      ledger: indexes.ledger,
      planIndex: indexes.planIndex,
    };
    const ledgerEntries = indexes.ledger.get(`${patientId}|${device.deviceId}`) ?? [];

    const rawSegments = intersectMany(usageSegments(timeline), window);
    if (!rawSegments.length) {
      perDevice.push({ deviceId: device.deviceId, kind: device.kind, rawMinutes: 0, qualifiedMinutes: 0, exclusionMinutes: 0 });
      continue;
    }
    const rawMinutes = sumMinutes(rawSegments);
    totalRawMinutes += rawMinutes;

    const blockers = deviceBlockers(context, window);
    settingDiffs.push(...buildSettingDiffs(context, window));

    let qualifiedMinutes = 0;
    let exclusionMinutes = 0;
    for (const segment of rawSegments) {
      const hit = intersect(segment, window);
      if (!hit) continue;

      // 硬门控按时间点逐段判定：未绑定、计量代次错配、资格台账暂停。
      // 用各门控状态变化时刻把片段切片，每片只携带当时成立的原因，避免整段误杀。
      const boundaries = new Set([hit.start, hit.end]);
      for (const binding of context.bindingIntervals) {
        if (binding.end > hit.start && binding.start < hit.end) {
          boundaries.add(Math.max(binding.start, hit.start));
          if (Number.isFinite(binding.end)) boundaries.add(Math.min(binding.end, hit.end));
        }
      }
      for (const epochEntry of timeline.epochs) {
        if (epochEntry.startAt > hit.start && epochEntry.startAt < hit.end) boundaries.add(epochEntry.startAt);
      }
      for (const entry of ledgerEntries) {
        if (entry.at > hit.start && entry.at < hit.end) boundaries.add(entry.at);
      }
      // 状态型门控的起止边界也要切片，保证每片内部门控原因恒定。
      for (const blocker of blockers) {
        if (blocker.start > hit.start && blocker.start < hit.end) boundaries.add(blocker.start);
        if (blocker.end > hit.start && blocker.end < hit.end) boundaries.add(blocker.end);
      }
      const points = [...boundaries].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);

      for (let i = 0; i < points.length - 1; i += 1) {
        const part = { start: points[i], end: points[i + 1] };
        if (part.end <= part.start) continue;
        const hardReasons = [];
        if (!boundAt(indexes.bindingIndex, patientId, device.deviceId, part.start)) hardReasons.push("not_bound");
        if (segment.epoch !== epochAt(timeline, part.start)) hardReasons.push("meter_epoch_mismatch");
        const suspended = ledgerSuspendedAt(indexes.ledger, patientId, device.deviceId, part.start);
        if (suspended) hardReasons.push(`suspended:${suspended.reason}`);

        const minutes = (part.end - part.start) / MINUTE_MS;
        if (hardReasons.length) {
          exclusionMinutes += minutes;
          exclusions.push({
            deviceId: device.deviceId,
            start: part.start,
            end: part.end,
            minutes,
            reasons: hardReasons,
            envelopeId: segment.envelopeId,
          });
          continue;
        }

        const stateReasons = blockersAtTime(blockers, part.start);
        if (!planAt(indexes.planIndex, patientId, part.start)) stateReasons.push("no_active_plan");
        if (inMaintenanceAt(timeline, part.start)) stateReasons.push("in_maintenance");
        const uniqueReasons = [...new Set(stateReasons)];
        if (uniqueReasons.length) {
          exclusionMinutes += minutes;
          exclusions.push({
            deviceId: device.deviceId,
            start: part.start,
            end: part.end,
            minutes,
            reasons: uniqueReasons,
            envelopeId: segment.envelopeId,
          });
        } else {
          qualifiedMinutes += minutes;
          qualifiedIntervals.push({
            start: part.start,
            end: part.end,
            deviceId: device.deviceId,
            envelopeId: segment.envelopeId,
          });
        }
      }
    }

    perDevice.push({
      deviceId: device.deviceId,
      kind: device.kind,
      rawMinutes,
      qualifiedMinutes,
      exclusionMinutes,
      onlineAtWindowEnd: isOnlineAt(timeline, window.end),
    });
  }

  // 跨设备重叠只计算一次：切片后任一时刻只贡献一份治疗时长，同时保留来源设备。
  const slices = slicesWithSources(qualifiedIntervals);
  const mergedQualified = mergeUnion(qualifiedIntervals);
  const overlapIntervals = slices
    .filter((slice) => slice.sources.length > 1)
    .map((slice) => ({
      start: slice.start,
      end: slice.end,
      deviceIds: slice.sources.map((index) => qualifiedIntervals[index].deviceId),
    }));
  const qualifiedMinutes = sumMinutes(mergedQualified);

  return {
    patientId,
    window,
    perDevice,
    qualifiedIntervals: mergedQualified,
    qualifiedMinutes,
    qualifiedHours: Math.round((qualifiedMinutes / 60) * 100) / 100,
    rawMinutes: totalRawMinutes,
    overlapMinutes: overlapIntervals.reduce((total, item) => total + (item.end - item.start) / MINUTE_MS, 0),
    overlapIntervals,
    exclusions: exclusions.sort((a, b) => a.start - b.start),
    settingDiffs: settingDiffs.sort((a, b) => a.at - b.at),
  };
}

export { deviceBlockers };
