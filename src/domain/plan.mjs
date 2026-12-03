// 氧疗计划：医生开出的氧疗范围（流量、浓度），按时间分段。
import { parseTime } from "./time.mjs";

export function buildPlanIndex(plans) {
  const index = new Map();
  for (const plan of plans ?? []) {
    const segments = plan.segments.map((segment) => ({
      planId: plan.planId,
      patientId: plan.patientId,
      start: parseTime(segment.startAt),
      end: segment.endAt ? parseTime(segment.endAt) : Number.POSITIVE_INFINITY,
      minFlowLpm: segment.minFlowLpm,
      maxFlowLpm: segment.maxFlowLpm,
      minConcentrationPct: segment.minConcentrationPct,
      maxConcentrationPct: segment.maxConcentrationPct,
    }));
    if (!index.has(plan.patientId)) index.set(plan.patientId, []);
    index.get(plan.patientId).push(...segments);
  }
  for (const segments of index.values()) segments.sort((a, b) => a.start - b.start);
  return index;
}

export function planAt(planIndex, patientId, time) {
  const segments = planIndex.get(patientId) ?? [];
  return segments.find((segment) => segment.start <= time && time < segment.end) ?? null;
}

export function settingWithinPlan(plan, setting) {
  if (!plan || !setting) return false;
  const flowOk = setting.flowLpm >= plan.minFlowLpm && setting.flowLpm <= plan.maxFlowLpm;
  const concentrationOk =
    setting.concentrationPct >= plan.minConcentrationPct && setting.concentrationPct <= plan.maxConcentrationPct;
  return flowOk && concentrationOk;
}

// 窗口内没有任何计划覆盖的缺口。
export function planGaps(planIndex, patientId, window) {
  const segments = (planIndex.get(patientId) ?? [])
    .filter((segment) => segment.end > window.start && segment.start < window.end)
    .map((segment) => ({
      start: Math.max(segment.start, window.start),
      end: Math.min(segment.end, window.end),
    }));
  const gaps = [];
  let cursor = window.start;
  for (const segment of segments.sort((a, b) => a.start - b.start)) {
    if (segment.start > cursor) gaps.push({ start: cursor, end: segment.start });
    cursor = Math.max(cursor, segment.end);
  }
  if (cursor < window.end) gaps.push({ start: cursor, end: window.end });
  return gaps.filter((item) => item.end > item.start);
}
