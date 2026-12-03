import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runCase } from "../src/domain/engine.mjs";
import { checkCase } from "../src/domain/case-schema.mjs";

const load = (name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/cases/${name}`, import.meta.url), "utf8"));

test("两份案例均通过结构校验且引擎可复现结果", () => {
  for (const name of ["case-a.json", "case-b.json"]) {
    const data = load(name);
    assert.deepEqual(checkCase(data), []);
    const result = runCase(data);
    assert.ok(result.evidence.length >= 1);
    assert.ok(result.nextActions.length >= 1);
  }
});

test("案例 A：在线时长不等于治疗时长，离线补传计证据、未确认/超计划设置与耗材失效被排除", () => {
  const result = runCase(load("case-a.json"));
  const [day1, day2] = result.evidence;

  // 第一天 540 分钟上报全部有效（含离线缓存补传的 180 分钟）。
  assert.equal(day1.qualifiedHours, 9);
  assert.ok(result.lateArrivals.some((item) => item.envelopeId === "a-env-007"));

  // 第二天全部上报被门控排除，有效治疗为 0，但上报小时仍保留。
  assert.equal(day2.qualifiedHours, 0);
  assert.equal(day2.rawMinutes, 510);
  const reasons = day2.exclusions.flatMap((item) => item.reasons);
  assert.ok(reasons.includes("setting_unconfirmed"));
  assert.ok(reasons.includes("setting_out_of_plan"));
  assert.ok(reasons.includes("consumable_expired"));

  // 重传 messageId 只保留一份事实。
  assert.ok(result.anomalies.some((item) => item.code === "duplicate_message" && item.messageId === "a-msg-007"));

  // 第一天按 9 有效小时 × 15 元结算，且已结算；第二天待结算。
  const [s1, s2] = result.settlements;
  assert.equal(s1.billableAmount, 135);
  assert.equal(s1.settled, true);
  assert.equal(s2.settled, false);
  assert.equal(s2.billableAmount, 0);
});

test("案例 A：设置差异能区分已确认且在计划内、已确认但超计划", () => {
  const result = runCase(load("case-a.json"));
  const diffs = result.evidence.flatMap((evidence) => evidence.settingDiffs);
  assert.ok(diffs.some((diff) => diff.status === "confirmed" && diff.withinPlan === true));
  assert.ok(diffs.some((diff) => diff.status === "confirmed" && diff.withinPlan === false));
});

test("案例 B：浓度不合格触发暂停，维修完成不自动恢复资格", () => {
  const result = runCase(load("case-b.json"));
  assert.ok(
    result.board.repairAnomalies.some(
      (item) => item.code === "repaired_but_still_suspended" && item.deviceId === "device-b1",
    ),
  );
  assert.ok(result.nextActions.some((action) => action.code === "eligibility_requires_restore"));
  // 自检失败影响的计划范围可见，且记录了复检通过时间。
  const risk = result.board.selfTestRisks.find((item) => item.deviceId === "device-b1");
  assert.ok(risk.affectedPlanRanges.length >= 1);
  assert.ok(risk.resolvedAt !== null);
});

test("案例 B：换机过渡期由备用机接续，连续性缺口为零，新机需完成交付/自检/确认三阶段", () => {
  const result = runCase(load("case-b.json"));
  const gap = result.continuityGaps.find((item) => item.replacementId === "repl-b-1");
  assert.equal(gap.gapMinutes, 0);
  assert.equal(gap.backupCovered, true);
  assert.deepEqual(gap.pendingStages, []);
});

test("案例 B：备用机与新机重叠只计一次，结算按去重后有效小时", () => {
  const result = runCase(load("case-b.json"));
  const target = result.evidence[1];
  assert.ok(target.overlapMinutes > 0);
  assert.ok(target.overlapIntervals[0].deviceIds.includes("device-b2"));
  assert.ok(target.overlapIntervals[0].deviceIds.includes("device-b3"));
  // 上报 16.5h，去重后有效 14h，处方 12h 封顶计费。
  const settlement = result.settlements.find((item) => item.windowId === "window-b-day2");
  assert.equal(settlement.qualifiedHours, 14);
  assert.equal(settlement.cappedBillableHours, 12);
  assert.equal(settlement.billableAmount, 216);
});

test("案例 B：小时表复位进入新代次，复位后片段有效；未知代次片段被标记错配", () => {
  const result = runCase(load("case-b.json"));
  const target = result.evidence[1];
  // b3-epoch-9 的 60 分钟片段被排除。
  assert.ok(
    target.exclusions.some(
      (item) => item.reasons.includes("meter_epoch_mismatch") && item.deviceId === "device-b3" && item.minutes === 60,
    ),
  );
  // 复位后 b3-epoch-2 的合法片段计入有效治疗。
  assert.ok(!target.exclusions.some((item) => item.deviceId === "device-b3" && item.start === Date.parse("2026-12-15T18:00:00.000Z")));
  // 未知代次产生数据质量异常。
  assert.ok(result.anomalies.some((item) => item.code === "epoch_mismatch"));
});

test("案例 B：报警静音未清除保持开放状态并产生处置动作", () => {
  const result = runCase(load("case-b.json"));
  const alarm = result.board.openAlarms.find((item) => item.deviceId === "device-b1");
  assert.ok(alarm);
  assert.ok(alarm.mutedAt !== null && alarm.clearedAt === null);
  assert.ok(result.nextActions.some((action) => action.code === "alarm_muted_uncleared"));
});

test("案例 B：延迟上传与重复消息被识别但不改变事实时间线", () => {
  const result = runCase(load("case-b.json"));
  assert.ok(result.lateArrivals.some((item) => item.envelopeId === "b-env-018"));
  assert.ok(result.anomalies.some((item) => item.code === "duplicate_message" && item.messageId === "b-msg-018"));
});

test("两份案例都给出可执行下一步，且优先级只取 1/2/3", () => {
  for (const name of ["case-a.json", "case-b.json"]) {
    const result = runCase(load(name));
    assert.ok(result.nextActions.length > 0);
    for (const action of result.nextActions) assert.ok([1, 2, 3].includes(action.priority));
  }
});
