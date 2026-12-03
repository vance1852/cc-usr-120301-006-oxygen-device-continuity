// 单台设备的事实时间线：把原始事件整理为代次、设置、自检、连接、电源、报警、维保、用机片段。
import { latestAt } from "./time.mjs";

function entry(event, extra = {}) {
  return { at: event.observedAt, envelopeId: event.envelopeId, epoch: event.deviceEpoch, ...extra };
}

export function buildDeviceTimeline(device, events) {
  const timeline = {
    device,
    anomalies: [],
    epochs: [{ epoch: device.epoch, startAt: parseRegisteredAt(device), reason: "registered", envelopeId: null }],
    deliveries: [],
    settingsReported: [],
    settingsConfirmed: [],
    selfTests: [],
    connections: [],
    power: [],
    alarms: [],
    maintenance: [],
    meterReadings: [],
    usage: [],
    replacementStages: [],
    backupStages: [],
  };
  const knownEpochs = new Set([device.epoch]);
  // 第一遍：先登记全部计量复位声明的新代次（newEpoch），避免复位后事件被误判为代次错配。
  for (const event of events) {
    if (event.operation === "meter_reset" && event.payload.newEpoch && !knownEpochs.has(event.payload.newEpoch)) {
      knownEpochs.add(event.payload.newEpoch);
    }
  }

  for (const event of events) {
    if (!knownEpochs.has(event.deviceEpoch)) {
      timeline.anomalies.push({
        code: "epoch_mismatch",
        envelopeId: event.envelopeId,
        message: `事件代次 ${event.deviceEpoch} 不属于设备 ${device.deviceId} 的已知计量代次`,
      });
    }
    switch (event.operation) {
      case "delivery":
        timeline.deliveries.push(entry(event));
        break;
      case "setting_reported":
        timeline.settingsReported.push(
          entry(event, {
            flowLpm: event.payload.flowLpm,
            concentrationPct: event.payload.concentrationPct,
            contractVersion: event.payload.contractVersion ?? null,
          }),
        );
        break;
      case "setting_confirmed":
        timeline.settingsConfirmed.push(
          entry(event, {
            flowLpm: event.payload.flowLpm,
            concentrationPct: event.payload.concentrationPct,
            actorId: event.reportedBy,
            withinPlan: event.payload.withinPlan ?? null,
          }),
        );
        break;
      case "self_test":
        timeline.selfTests.push(
          entry(event, {
            pass: Boolean(event.payload.pass),
            concentrationPct: event.payload.concentrationPct ?? null,
            flowLpm: event.payload.flowLpm ?? null,
            risk: event.payload.risk ?? (event.payload.pass ? "none" : "concentration_low"),
          }),
        );
        break;
      case "device_online":
      case "device_offline":
        timeline.connections.push(entry(event, { online: event.operation === "device_online" }));
        break;
      case "power_interrupted":
      case "power_restored":
        timeline.power.push(entry(event, { powered: event.operation === "power_restored" }));
        break;
      case "alarm_raised":
      case "alarm_muted":
      case "alarm_cleared":
        timeline.alarms.push(entry(event, { state: event.operation.replace("alarm_", ""), code: event.payload.alarmCode ?? "generic" }));
        break;
      case "maintenance_started":
      case "maintenance_completed":
        timeline.maintenance.push(entry(event, { state: event.operation.replace("maintenance_", "") }));
        break;
      case "meter_reading":
        timeline.meterReadings.push(entry(event, { readingHours: event.payload.totalHours }));
        break;
      case "meter_reset": {
        const newEpoch = event.payload.newEpoch;
        if (!newEpoch) {
          timeline.anomalies.push({ code: "meter_reset_without_epoch", envelopeId: event.envelopeId, message: "计量复位未声明新代次" });
        } else if (timeline.epochs.some((item) => item.epoch === newEpoch)) {
          timeline.anomalies.push({ code: "epoch_reused", envelopeId: event.envelopeId, message: `复位后代次 ${newEpoch} 已被使用` });
        } else {
          knownEpochs.add(newEpoch);
          timeline.epochs.push({ epoch: newEpoch, startAt: event.observedAt, reason: event.payload.reason ?? "meter_reset", envelopeId: event.envelopeId });
        }
        timeline.meterReadings.push(entry(event, { readingHours: event.payload.totalHours ?? 0, reset: true }));
        break;
      }
      case "usage_increment":
        timeline.usage.push({
          start: Date.parse(event.payload.startAt),
          end: Date.parse(event.payload.endAt),
          epoch: event.deviceEpoch,
          envelopeId: event.envelopeId,
          observedAt: event.observedAt,
        });
        break;
      case "replacement_delivered":
      case "replacement_self_tested":
      case "replacement_confirmed":
        timeline.replacementStages.push(entry(event, { stage: event.operation.replace("replacement_", "") }));
        break;
      case "backup_activated":
      case "backup_deactivated":
        timeline.backupStages.push(entry(event, { active: event.operation === "backup_activated" }));
        break;
      default:
        break;
    }
  }

  // 同一计量代次内总小时表读数不得倒退；跨代次从 0 起算属正常。
  for (const epoch of knownEpochs) {
    let previous = null;
    for (const reading of timeline.meterReadings.filter((item) => item.epoch === epoch && !item.reset)) {
      if (previous != null && reading.readingHours < previous.readingHours) {
        timeline.anomalies.push({
          code: "meter_regression",
          envelopeId: reading.envelopeId,
          message: `代次 ${epoch} 内累计小时表读数倒退（${previous.readingHours} -> ${reading.readingHours}）`,
        });
      }
      previous = reading;
    }
  }
  return timeline;
}

function parseRegisteredAt(device) {
  return Date.parse(device.registeredAt);
}

export function isPoweredAt(timeline, time) {
  const latest = latestAt(timeline.power, time);
  return latest ? latest.powered : true;
}

export function isOnlineAt(timeline, time) {
  const latest = latestAt(timeline.connections, time);
  return latest ? latest.online : true;
}

export function effectiveSettingAt(timeline, time) {
  // 未确认的设置变更不能被后台当成已经生效：有效设置只取确认值。
  return latestAt(timeline.settingsConfirmed, time);
}

export function reportedSettingAt(timeline, time) {
  return latestAt(timeline.settingsReported, time);
}

export function latestSelfTestAt(timeline, time) {
  return latestAt(timeline.selfTests, time);
}

export function activeAlarmAt(timeline, time) {
  const latest = latestAt(timeline.alarms, time);
  // 静音只是消音，未清除前报警仍然成立。
  return latest && latest.state !== "cleared" ? latest : null;
}

export function inMaintenanceAt(timeline, time) {
  const latest = latestAt(timeline.maintenance, time);
  return Boolean(latest && latest.state === "started");
}

export function maintenanceOverdueAt(device, time, timeline = null) {
  if (!device.maintenanceIntervalDays) return null;
  const intervalMs = device.maintenanceIntervalDays * 86_400_000;
  let baseline = device.lastMaintenanceAt ? Date.parse(device.lastMaintenanceAt) : parseRegisteredAt(device);
  // 事件流中的保养完成会刷新保养基准。
  if (timeline) {
    for (const entry of timeline.maintenance) {
      if (entry.state === "completed" && entry.at <= time && entry.at > baseline) baseline = entry.at;
    }
  }
  const dueAt = baseline + intervalMs;
  // 到期时刻之后才算逾期；正在维修由 inMaintenanceAt 另行门控。
  return time > dueAt ? dueAt : null;
}

export function selfTestValidAt(timeline, device, time) {
  const test = latestSelfTestAt(timeline, time);
  if (!test) return { ok: false, reason: "self_test_missing", test: null };
  if (!test.pass) return { ok: false, reason: "self_test_failed", test };
  if (device.selfTestValidHours && time - test.at > device.selfTestValidHours * 3_600_000) {
    return { ok: false, reason: "self_test_expired", test };
  }
  return { ok: true, reason: null, test };
}

export function epochAt(timeline, time) {
  let current = timeline.epochs[0];
  for (const epoch of timeline.epochs) {
    if (epoch.startAt <= time) current = epoch;
  }
  return current.epoch;
}

export function usageSegments(timeline) {
  return timeline.usage
    .filter((segment) => segment.end > segment.start)
    .sort((a, b) => a.start - b.start);
}
