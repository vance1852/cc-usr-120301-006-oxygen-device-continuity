import test from "node:test";
import assert from "node:assert/strict";
import { runCase } from "../src/domain/engine.mjs";

const T0 = "2026-12-10T00:00:00.000Z";
const T = (hours) => new Date(Date.parse(T0) + hours * 3_600_000).toISOString();

let seq = 0;
function evt(partial) {
  seq += 1;
  return {
    envelopeId: `env-${String(seq).padStart(3, "0")}`,
    messageId: partial.messageId ?? `msg-${String(seq).padStart(3, "0")}`,
    deviceId: partial.deviceId ?? null,
    deviceEpoch: partial.deviceEpoch ?? null,
    reportedBy: partial.reportedBy ?? "tech",
    operation: partial.operation,
    sequence: seq,
    observedAt: partial.observedAt,
    receivedAt: partial.receivedAt ?? partial.observedAt,
    payload: partial.payload ?? {},
  };
}

function baseCase(events, { devices, bindings, consumables } = {}) {
  return {
    caseId: "unit-case",
    asOf: T(48),
    currency: "CNY",
    ratePerHour: 10,
    actors: [
      { actorId: "tech", role: "device_technician", label: "技师" },
      { actorId: "coord", role: "care_coordinator", label: "随访员" },
      { actorId: "pat", role: "patient", label: "患者" },
    ],
    patients: [{ patientId: "p1", label: "单元患者" }],
    devices: devices ?? [
      {
        deviceId: "d1",
        kind: "oxygen_concentrator",
        epoch: "e1",
        registeredAt: T(-24),
        selfTestValidHours: 72,
        maintenanceIntervalDays: 30,
      },
    ],
    plans: [
      {
        planId: "plan-1",
        patientId: "p1",
        segments: [
          { startAt: T0, endAt: null, minFlowLpm: 1, maxFlowLpm: 3, minConcentrationPct: 90, maxConcentrationPct: 96 },
        ],
      },
    ],
    bindings: bindings ?? [{ patientId: "p1", deviceId: "d1", role: "primary", startAt: T0, endAt: null }],
    consumables: consumables ?? [],
    windows: [
      { windowId: "w1", patientId: "p1", startAt: T0, endAt: T(24), prescribedHours: 10, ratePerHour: 10 },
    ],
    followUps: [],
    events,
  };
}

function setupDevice(deviceId = "d1", epoch = "e1", extra = []) {
  return [
    evt({ deviceId, deviceEpoch: epoch, operation: "self_test", observedAt: T(0.5), payload: { pass: true, concentrationPct: 93, flowLpm: 2 } }),
    evt({ deviceId, deviceEpoch: epoch, operation: "setting_reported", observedAt: T(0.6), payload: { flowLpm: 2, concentrationPct: 93 } }),
    evt({ deviceId, deviceEpoch: epoch, reportedBy: "coord", operation: "setting_confirmed", observedAt: T(0.7), payload: { patientId: "p1", flowLpm: 2, concentrationPct: 93, withinPlan: true } }),
    ...extra,
  ];
}

function usage(deviceId, epoch, startHour, endHour, totalHours, payloadExtra = {}) {
  return evt({
    deviceId,
    deviceEpoch: epoch,
    operation: "usage_increment",
    observedAt: T(endHour),
    payload: { patientId: "p1", startAt: T(startHour), endAt: T(endHour), minutes: (endHour - startHour) * 60, totalHours, ...payloadExtra },
  });
}

test("在线用机在全部门控通过时计为有效治疗，按有效小时结算", () => {
  const result = runCase(baseCase([...setupDevice(), usage("d1", "e1", 1, 5, 4)]));
  const evidence = result.evidence[0];
  assert.equal(evidence.qualifiedHours, 4);
  assert.equal(evidence.exclusions.length, 0);
  assert.equal(result.settlements[0].billableAmount, 40);
});

test("离线期间已确认设置下的缓存片段仍计证据，按观察时间归位", () => {
  const events = [
    ...setupDevice(
      "d1",
      "e1",
      [
        evt({ deviceId: "d1", deviceEpoch: "e1", operation: "device_offline", observedAt: T(6), payload: { patientId: "p1" } }),
        evt({ deviceId: "d1", deviceEpoch: "e1", operation: "device_online", observedAt: T(10), receivedAt: T(10.1), payload: { patientId: "p1" } }),
      ],
    ),
    usage("d1", "e1", 1, 5, 4),
    { ...usage("d1", "e1", 6, 9, 7), receivedAt: T(10.1) },
  ];
  const result = runCase(baseCase(events));
  assert.equal(result.evidence[0].qualifiedHours, 7);
  assert.ok(result.lateArrivals.some((item) => item.delayMinutes >= 60));
});

test("未确认的设置变更不生效：上报与确认不一致期间的用机被排除", () => {
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 3, 2),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "setting_reported", observedAt: T(3), payload: { flowLpm: 5, concentrationPct: 93 } }),
    usage("d1", "e1", 3, 5, 4),
  ];
  const result = runCase(baseCase(events));
  const evidence = result.evidence[0];
  assert.equal(evidence.qualifiedHours, 2);
  assert.ok(evidence.exclusions.some((item) => item.reasons.includes("setting_unconfirmed")));
});

test("确认设置超出氧疗计划范围的用机被排除", () => {
  const events = [
    ...setupDevice(),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "setting_reported", observedAt: T(2), payload: { flowLpm: 6, concentrationPct: 93 } }),
    evt({ deviceId: "d1", deviceEpoch: "e1", reportedBy: "coord", operation: "setting_confirmed", observedAt: T(2.1), payload: { patientId: "p1", flowLpm: 6, concentrationPct: 93, withinPlan: false } }),
    usage("d1", "e1", 2.1, 6.1, 4),
  ];
  const result = runCase(baseCase(events));
  assert.equal(result.evidence[0].qualifiedHours, 0);
  assert.ok(result.evidence[0].exclusions.every((item) => item.reasons.includes("setting_out_of_plan")));
});

test("浓度自检不合格期间的用机不计证据，复检通过后恢复", () => {
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 3, 2),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "self_test", observedAt: T(3), payload: { pass: false, concentrationPct: 80, risk: "concentration_low" } }),
    usage("d1", "e1", 3, 6, 5),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "self_test", observedAt: T(6), payload: { pass: true, concentrationPct: 94, risk: "none" } }),
    usage("d1", "e1", 6, 8, 7),
  ];
  const result = runCase(baseCase(events));
  assert.equal(result.evidence[0].qualifiedHours, 4);
  assert.ok(result.evidence[0].exclusions.some((item) => item.reasons.includes("self_test_failed")));
  assert.ok(result.board.selfTestRisks.some((risk) => risk.resolvedAt !== null));
});

test("电源中断时段不产生有效治疗", () => {
  const events = [
    ...setupDevice(),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "power_interrupted", observedAt: T(3), payload: { patientId: "p1" } }),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "power_restored", observedAt: T(5), payload: { patientId: "p1" } }),
    usage("d1", "e1", 1, 7, 6),
  ];
  const result = runCase(baseCase(events));
  assert.equal(result.evidence[0].qualifiedHours, 4);
  assert.ok(result.evidence[0].exclusions.some((item) => item.reasons.includes("power_outage")));
});

test("耗材适用期外的用机被排除，换新后恢复", () => {
  const consumables = [
    { consumableId: "c1", deviceId: "d1", kind: "filter", installedAt: T0, expireAt: T(4) },
  ];
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 8, 7),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "consumable_installed", observedAt: T(6), payload: { patientId: "p1", consumableId: "c2", kind: "filter", expireAt: T(20) } }),
  ];
  const result = runCase(baseCase(events, { consumables }));
  const minutes = result.evidence[0].exclusions
    .filter((item) => item.reasons.includes("consumable_expired"))
    .reduce((total, item) => total + item.minutes, 0);
  assert.equal(minutes, 120); // 04:00-06:00
  assert.equal(result.evidence[0].qualifiedHours, 5);
});

test("小时表复位进入新计量代次：新代次片段有效，未知代次片段被标记错配", () => {
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 3, 2),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "meter_reset", observedAt: T(3), payload: { patientId: "p1", oldEpoch: "e1", newEpoch: "e2", totalHours: 2, reason: "meter_replaced" } }),
    usage("d1", "e2", 3, 5, 2),
    usage("d1", "e9", 5, 6, 1),
  ];
  const result = runCase(baseCase(events));
  assert.equal(result.evidence[0].qualifiedHours, 4);
  assert.ok(result.evidence[0].exclusions.some((item) => item.reasons.includes("meter_epoch_mismatch")));
  assert.ok(result.anomalies.some((item) => item.code === "epoch_mismatch"));
});

test("维修完成不自动恢复资格：显式暂停在修竣后仍然有效，需 eligibility_restored", () => {
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 2, 1),
    evt({ operation: "eligibility_suspended", observedAt: T(2), reportedBy: "coord", payload: { patientId: "p1", deviceId: "d1", reason: "self_test_failed" } }),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "maintenance_started", observedAt: T(2.5), payload: { patientId: "p1" } }),
    usage("d1", "e1", 2.5, 3.5, 2),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "maintenance_completed", observedAt: T(4), payload: { patientId: "p1" } }),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "self_test", observedAt: T(4.2), payload: { pass: true, concentrationPct: 94 } }),
    usage("d1", "e1", 4.5, 6.5, 4),
    evt({ operation: "eligibility_restored", observedAt: T(7), reportedBy: "coord", payload: { patientId: "p1", deviceId: "d1", reason: "retest_passed" } }),
    usage("d1", "e1", 7, 9, 6),
  ];
  const result = runCase(baseCase(events));
  assert.ok(result.board.repairAnomalies.some((item) => item.code === "repaired_but_still_suspended"));
  assert.equal(result.evidence[0].qualifiedHours, 3); // 1h + 恢复后 2h
  assert.ok(result.nextActions.some((action) => action.code === "eligibility_requires_restore"));
});

test("两台设备重叠的有效治疗只计算一次并保留来源", () => {
  const devices = [
    { deviceId: "d1", kind: "oxygen_concentrator", epoch: "e1", registeredAt: T(-24), selfTestValidHours: 72, maintenanceIntervalDays: 30 },
    { deviceId: "d2", kind: "backup_concentrator", epoch: "b1", registeredAt: T(-24), selfTestValidHours: 72, maintenanceIntervalDays: 30 },
  ];
  const bindings = [
    { patientId: "p1", deviceId: "d1", role: "primary", startAt: T0, endAt: null },
    { patientId: "p1", deviceId: "d2", role: "backup", startAt: T0, endAt: null },
  ];
  const events = [
    ...setupDevice("d1", "e1"),
    ...setupDevice("d2", "b1"),
    usage("d1", "e1", 1, 5, 4),
    usage("d2", "b1", 3, 7, 4),
  ];
  const result = runCase(baseCase(events, { devices, bindings }));
  const evidence = result.evidence[0];
  assert.equal(evidence.overlapMinutes, 120);
  assert.equal(evidence.qualifiedHours, 6); // 并集 1-7 共 6 小时
  assert.deepEqual(evidence.overlapIntervals[0].deviceIds.sort(), ["d1", "d2"]);
  assert.equal(result.settlements[0].overlapDedupedHours, 2);
});

test("未绑定患者的用机片段整体排除（设备已登记绑定但绑定区间不覆盖片段时刻）", () => {
  const devices = [
    { deviceId: "d1", kind: "oxygen_concentrator", epoch: "e1", registeredAt: T(-24), selfTestValidHours: 72, maintenanceIntervalDays: 30 },
  ];
  const bindings = [{ patientId: "p1", deviceId: "d1", role: "primary", startAt: T(5), endAt: null }];
  const events = [
    ...setupDevice("d1", "e1"),
    usage("d1", "e1", 1, 7, 6),
  ];
  const result = runCase(baseCase(events, { devices, bindings }));
  assert.equal(result.evidence[0].qualifiedHours, 2); // 仅 5:00 之后
  assert.ok(result.evidence[0].exclusions.some((item) => item.reasons.includes("not_bound")));
});

test("维护周期逾期后阻断证据，保养完成后恢复", () => {
  const devices = [
    { deviceId: "d1", kind: "oxygen_concentrator", epoch: "e1", registeredAt: T(-24), selfTestValidHours: 72, maintenanceIntervalDays: 20 / 24, lastMaintenanceAt: T(-14) },
  ];
  const events = [
    ...setupDevice(),
    usage("d1", "e1", 1, 10, 9),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "maintenance_started", observedAt: T(8), payload: { patientId: "p1" } }),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "maintenance_completed", observedAt: T(9), payload: { patientId: "p1" } }),
  ];
  const result = runCase(baseCase(events, { devices }));
  const reasons = result.evidence[0].exclusions.flatMap((item) => item.reasons);
  assert.ok(reasons.includes("maintenance_overdue"));
  assert.ok(reasons.includes("in_maintenance"));
  // 逾期 T(6) 到维修开始 T(8) 阻断 2 小时，维修中阻断 1 小时。
  const overdueMinutes = result.evidence[0].exclusions
    .filter((item) => item.reasons.includes("maintenance_overdue"))
    .reduce((total, item) => total + item.minutes, 0);
  assert.equal(overdueMinutes, 120);
});

test("结算金额受处方小时上限约束", () => {
  const data = baseCase([...setupDevice(), usage("d1", "e1", 1, 13, 12)]);
  const result = runCase(data);
  assert.equal(result.settlements[0].qualifiedHours, 12);
  assert.equal(result.settlements[0].cappedBillableHours, 10);
  assert.equal(result.settlements[0].billableAmount, 100);
});

test("asOf 之后才接收到的事件不进入任何派生结果", () => {
  const data = baseCase([
    ...setupDevice(),
    usage("d1", "e1", 1, 3, 2),
    { ...usage("d1", "e1", 3, 9, 8), receivedAt: T(30) },
  ]);
  data.asOf = T(24);
  const result = runCase(data);
  // 第二段 observedAt 在窗口内，但入口在 asOf 之后才收到，视为尚未补传。
  assert.equal(result.evidence[0].qualifiedHours, 2);
  assert.equal(result.board.openAlarms.length, 0);
});

test("无耗材登记的设备不做耗材门控，登记耗材后失效区间才阻断", () => {
  const withoutConsumables = runCase(baseCase([...setupDevice(), usage("d1", "e1", 1, 5, 4)]));
  assert.equal(withoutConsumables.evidence[0].qualifiedHours, 4);
  const withExpiredConsumable = runCase(
    baseCase([...setupDevice(), usage("d1", "e1", 1, 5, 4)], {
      consumables: [{ consumableId: "c1", deviceId: "d1", kind: "filter", installedAt: T0, expireAt: T(3) }],
    }),
  );
  assert.equal(withExpiredConsumable.evidence[0].qualifiedHours, 2);
  assert.ok(
    withExpiredConsumable.evidence[0].exclusions.some((item) => item.reasons.includes("consumable_expired")),
  );
});

test("案例结构校验拒绝未知事件类型和未知设备引用", () => {
  const data = baseCase([
    ...setupDevice(),
    evt({ deviceId: "d1", deviceEpoch: "e1", operation: "not_a_real_operation", observedAt: T(2), payload: {} }),
  ]);
  assert.throws(() => runCase(data), /未知事件类型/);
});
