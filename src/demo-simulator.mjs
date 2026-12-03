// 本地模拟器演示：离线缓存补传、断电、报警静音、计量复位换代、备用机切换，
// 生成一个完整案例并直接送入领域引擎，打印中文报告。
import { DeviceSimulator, resetSimulatorCounter } from "./simulator/device-simulator.mjs";
import { runCase } from "./domain/engine.mjs";
import { renderTextReport } from "./domain/report.mjs";

resetSimulatorCounter();
const start = "2026-12-10T00:00:00.000Z";
const primary = new DeviceSimulator({
  deviceId: "sim-device-primary",
  epoch: "sim-epoch-1",
  patientId: "sim-patient-1",
  reportedBy: "sim-tech",
  startAt: start,
});
const backup = new DeviceSimulator({
  deviceId: "sim-device-backup",
  epoch: "sim-epoch-b1",
  patientId: "sim-patient-1",
  reportedBy: "sim-tech",
  startAt: start,
});

primary.advance(30);
primary.selfTest({ pass: true, concentrationPct: 93, flowLpm: 2 });
primary.reportSetting({ flowLpm: 2, concentrationPct: 93 });
primary.confirmSetting({ flowLpm: 2, concentrationPct: 93 });
primary.runUsage(120); // 2h 有效治疗
primary.raiseAlarm("oxygen_low");
primary.muteAlarm(); // 静音但不清除
primary.goOffline();
primary.advance(60);
primary.runUsage(90); // 离线已确认范围内继续工作，片段缓存
primary.goOnline(); // 缓存补传：observedAt 早、receivedAt 晚
primary.powerInterrupt(120); // 断电 2h，不产生用机片段
primary.runUsage(60);
primary.clearAlarm("oxygen_low");
primary.resetMeter("hour_meter_replaced"); // 更换小时表，进入新代次
primary.runUsage(60);

backup.advance(240);
backup.selfTest({ pass: true, concentrationPct: 92, flowLpm: 2 });
backup.reportSetting({ flowLpm: 2, concentrationPct: 92 });
backup.confirmSetting({ flowLpm: 2, concentrationPct: 92 });
backup.backupSwitch(true);
backup.runUsage(60); // 与主机某段重叠，结算只计一次
backup.backupSwitch(false);

const events = [...primary.drain(), ...backup.drain()].sort(
  (a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt) || a.envelopeId.localeCompare(b.envelopeId),
);
const endMs = Date.parse(start) + 12 * 3_600_000;
const caseData = {
  caseId: "simulator-demo",
  asOf: new Date(endMs).toISOString(),
  currency: "CNY",
  ratePerHour: 12,
  actors: [
    { actorId: "sim-tech", role: "device_technician", label: "模拟技师" },
    { actorId: "sim-coord", role: "care_coordinator", label: "模拟随访员" },
  ],
  patients: [{ patientId: "sim-patient-1", label: "模拟患者" }],
  devices: [
    {
      deviceId: "sim-device-primary",
      kind: "oxygen_concentrator",
      epoch: "sim-epoch-1",
      registeredAt: start,
      selfTestValidHours: 72,
      maintenanceIntervalDays: 30,
    },
    {
      deviceId: "sim-device-backup",
      kind: "backup_concentrator",
      epoch: "sim-epoch-b1",
      registeredAt: start,
      selfTestValidHours: 72,
      maintenanceIntervalDays: 30,
    },
  ],
  plans: [
    {
      planId: "sim-plan-1",
      patientId: "sim-patient-1",
      segments: [
        {
          startAt: start,
          endAt: new Date(endMs).toISOString(),
          minFlowLpm: 1,
          maxFlowLpm: 3,
          minConcentrationPct: 90,
          maxConcentrationPct: 96,
        },
      ],
    },
  ],
  bindings: [
    { patientId: "sim-patient-1", deviceId: "sim-device-primary", role: "primary", startAt: start },
    { patientId: "sim-patient-1", deviceId: "sim-device-backup", role: "backup", startAt: start },
  ],
  consumables: [],
  windows: [
    {
      windowId: "sim-window-1",
      patientId: "sim-patient-1",
      startAt: start,
      endAt: new Date(endMs).toISOString(),
      prescribedHours: 8,
      ratePerHour: 12,
    },
  ],
  followUps: [],
  events,
};

console.log(renderTextReport(runCase(caseData)));
