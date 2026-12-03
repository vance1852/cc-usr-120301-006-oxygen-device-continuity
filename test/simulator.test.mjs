import test from "node:test";
import assert from "node:assert/strict";
import { DeviceSimulator, resetSimulatorCounter } from "../src/simulator/device-simulator.mjs";
import { runCase } from "../src/domain/engine.mjs";

const start = "2026-12-10T00:00:00.000Z";

function makeSimulator() {
  resetSimulatorCounter();
  return new DeviceSimulator({
    deviceId: "sim-d1",
    epoch: "sim-e1",
    patientId: "sim-p1",
    reportedBy: "sim-tech",
    startAt: start,
  });
}

test("离线期间事件缓存，重连后补传且 receivedAt 晚于 observedAt", () => {
  const sim = makeSimulator();
  sim.selfTest({ pass: true, concentrationPct: 93, flowLpm: 2 });
  sim.reportSetting({ flowLpm: 2, concentrationPct: 93 });
  sim.confirmSetting({ flowLpm: 2, concentrationPct: 93 });
  sim.goOffline();
  sim.advance(60);
  sim.runUsage(60);
  // 离线期间不上传，片段留在本地缓存。
  assert.equal(sim.drain().filter((event) => event.operation === "usage_increment").length, 0);
  assert.equal(sim.pendingUpload.filter((event) => event.operation === "usage_increment").length, 1);
  sim.advance(30); // 重连前继续离线，制造观察时间与接收时间的差。
  sim.goOnline();
  const events = sim.drain();
  assert.equal(sim.pendingUpload.length, 0);
  const offlineUsage = events.find((event) => event.operation === "usage_increment");
  assert.ok(offlineUsage);
  assert.ok(Date.parse(offlineUsage.receivedAt) > Date.parse(offlineUsage.observedAt));
  const offlineEvent = events.find((event) => event.operation === "device_offline");
  const onlineEvent = events.find((event) => event.operation === "device_online");
  assert.ok(Date.parse(offlineEvent.observedAt) < Date.parse(onlineEvent.observedAt));
});

test("断电期间不产生用机片段，并保留中断与恢复时间", () => {
  const sim = makeSimulator();
  sim.selfTest({ pass: true, concentrationPct: 93, flowLpm: 2 });
  sim.confirmSetting({ flowLpm: 2, concentrationPct: 93 });
  sim.runUsage(60);
  sim.powerInterrupt(120);
  sim.runUsage(60);
  const events = sim.drain();
  assert.ok(events.some((event) => event.operation === "power_interrupted"));
  assert.ok(events.some((event) => event.operation === "power_restored"));
  const usages = events.filter((event) => event.operation === "usage_increment");
  assert.equal(usages.length, 2);
  for (const usage of usages) assert.equal(usage.payload.minutes, 60);
});

test("小时表复位后进入新计量代次并从零累计", () => {
  const sim = makeSimulator();
  sim.selfTest({ pass: true, concentrationPct: 93, flowLpm: 2 });
  sim.confirmSetting({ flowLpm: 2, concentrationPct: 93 });
  sim.runUsage(120);
  assert.equal(sim.epoch, "sim-e1");
  sim.resetMeter("hour_meter_replaced");
  assert.notEqual(sim.epoch, "sim-e1");
  assert.equal(sim.totalHours, 0);
  sim.runUsage(30);
  const events = sim.drain();
  const reset = events.find((event) => event.operation === "meter_reset");
  assert.equal(reset.payload.newEpoch, sim.epoch);
  const afterReset = events.filter((event) => event.operation === "usage_increment").at(-1);
  assert.equal(afterReset.deviceEpoch, sim.epoch);
  assert.equal(afterReset.payload.totalHours, 0.5);
});

test("报警静音不等于清除，状态在事实流中分别保留", () => {
  const sim = makeSimulator();
  sim.raiseAlarm("oxygen_low");
  sim.muteAlarm();
  const events = sim.drain();
  assert.equal(events.at(-2).operation, "alarm_raised");
  assert.equal(events.at(-1).operation, "alarm_muted");
  assert.ok(!events.some((event) => event.operation === "alarm_cleared"));
});

test("模拟事件可以直接送入领域引擎并得到有效治疗证据", () => {
  const primary = makeSimulator();
  primary.selfTest({ pass: true, concentrationPct: 93, flowLpm: 2 });
  primary.reportSetting({ flowLpm: 2, concentrationPct: 93 });
  primary.confirmSetting({ flowLpm: 2, concentrationPct: 93 });
  primary.runUsage(120);
  const end = new Date(Date.parse(start) + 4 * 3_600_000).toISOString();
  const result = runCase({
    caseId: "sim-unit",
    asOf: end,
    ratePerHour: 10,
    actors: [{ actorId: "sim-tech", role: "device_technician", label: "技师" }],
    patients: [{ patientId: "sim-p1", label: "模拟患者" }],
    devices: [
      {
        deviceId: "sim-d1",
        kind: "oxygen_concentrator",
        epoch: "sim-e1",
        registeredAt: start,
        selfTestValidHours: 72,
        maintenanceIntervalDays: 30,
      },
    ],
    plans: [
      {
        planId: "sim-plan",
        patientId: "sim-p1",
        segments: [
          { startAt: start, endAt: end, minFlowLpm: 1, maxFlowLpm: 3, minConcentrationPct: 90, maxConcentrationPct: 96 },
        ],
      },
    ],
    bindings: [{ patientId: "sim-p1", deviceId: "sim-d1", role: "primary", startAt: start, endAt: null }],
    consumables: [],
    windows: [{ windowId: "sim-w", patientId: "sim-p1", startAt: start, endAt: end, prescribedHours: 5, ratePerHour: 10 }],
    followUps: [],
    events: primary.drain(),
  });
  assert.equal(result.evidence[0].qualifiedHours, 2);
  assert.equal(result.settlements[0].billableAmount, 20);
});
