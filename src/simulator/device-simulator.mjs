// 本地制氧机模拟：确定性虚拟时钟，支持断连缓存补传、计量复位换代、断电、报警、备用机切换。
// 产出的事件与 fixtures/cases 使用同一封装结构，可直接送入领域引擎。
let counter = 0;
function nextId(prefix) {
  counter += 1;
  return `${prefix}-${String(counter).padStart(4, "0")}`;
}

export function resetSimulatorCounter(value = 0) {
  counter = value;
}

export class DeviceSimulator {
  constructor({ deviceId, epoch, patientId, reportedBy, startAt, selfTestValidHours = 72, maintenanceIntervalDays = 30 }) {
    this.deviceId = deviceId;
    this.epoch = epoch;
    this.initialEpoch = epoch;
    this.patientId = patientId;
    this.reportedBy = reportedBy;
    this.clock = Date.parse(startAt);
    this.online = true;
    this.powered = true;
    this.sequence = 0;
    this.events = [];
    this.pendingUpload = [];
    this.totalHours = 0;
    this.lastUsageEnd = null;
    this.selfTestValidHours = selfTestValidHours;
    this.maintenanceIntervalDays = maintenanceIntervalDays;
  }

  advance(minutes) {
    this.clock += minutes * 60_000;
    return this;
  }

  #envelope(operation, payload, observedAt = this.clock) {
    this.sequence += 1;
    return {
      envelopeId: nextId("env"),
      messageId: nextId("msg"),
      deviceId: this.deviceId,
      deviceEpoch: this.epoch,
      reportedBy: this.reportedBy,
      operation,
      sequence: this.sequence,
      observedAt: new Date(observedAt).toISOString(),
      receivedAt: null,
      payload,
    };
  }

  #emit(operation, payload, observedAt = this.clock) {
    const event = this.#envelope(operation, payload, observedAt);
    if (this.online) {
      // 在线时观察时间即入口接收时间。
      event.receivedAt = new Date(observedAt).toISOString();
      this.events.push(event);
    } else {
      // 离线期间事件进入本地缓存，receivedAt 留待重连时补盖。
      this.pendingUpload.push(event);
    }
    return event;
  }

  goOffline() {
    if (!this.online) return this;
    this.online = false;
    this.#emit("device_offline", { reason: "connection_lost", patientId: this.patientId });
    return this;
  }

  goOnline() {
    if (this.online) return this;
    this.online = true;
    const backOnline = this.#envelope("device_online", { reason: "connection_restored", patientId: this.patientId });
    backOnline.receivedAt = new Date(this.clock).toISOString();
    // 缓存片段按原始观察时间补传，但接收时间是重连时刻——模拟真实延迟上传。
    for (const event of this.pendingUpload.splice(0)) {
      event.receivedAt = new Date(this.clock).toISOString();
      this.events.push(event);
    }
    this.events.push(backOnline);
    this.events.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
    return this;
  }

  powerInterrupt(minutes) {
    this.#emit("power_interrupted", { patientId: this.patientId, reason: "mains_lost" });
    this.powered = false;
    this.advance(minutes);
    this.powered = true;
    this.#emit("power_restored", { patientId: this.patientId, reason: "mains_restored" });
    return this;
  }

  raiseAlarm(alarmCode) {
    this.#emit("alarm_raised", { alarmCode, patientId: this.patientId });
    return this;
  }

  muteAlarm() {
    this.#emit("alarm_muted", { patientId: this.patientId });
    return this;
  }

  clearAlarm(alarmCode) {
    this.#emit("alarm_cleared", { alarmCode, patientId: this.patientId });
    return this;
  }

  reportSetting({ flowLpm, concentrationPct, contractVersion = "v1" }) {
    this.#emit("setting_reported", { flowLpm, concentrationPct, contractVersion });
    return this;
  }

  confirmSetting({ flowLpm, concentrationPct, withinPlan = true }) {
    this.#emit("setting_confirmed", { flowLpm, concentrationPct, withinPlan, patientId: this.patientId });
    return this;
  }

  selfTest({ pass, concentrationPct, flowLpm = 2, risk = pass ? "none" : "concentration_low" }) {
    this.#emit("self_test", { pass, concentrationPct, flowLpm, risk });
    return this;
  }

  // 记录一段实际用机：断电期间不出片段；离线时片段进入缓存，重连后补传。
  runUsage(minutes) {
    if (!this.powered) return this;
    const start = this.lastUsageEnd ?? this.clock;
    this.advance(minutes);
    const end = this.clock;
    this.totalHours = Math.round((this.totalHours + minutes / 60) * 100) / 100;
    this.lastUsageEnd = end;
    this.#emit(
      "usage_increment",
      {
        startAt: new Date(start).toISOString(),
        endAt: new Date(end).toISOString(),
        minutes,
        totalHours: this.totalHours,
        patientId: this.patientId,
      },
      end,
    );
    return this;
  }

  // 累计小时表更换或复位：进入新的计量代次，旧代次序号不再沿用。
  resetMeter(reason = "meter_replaced") {
    const newEpoch = `${this.initialEpoch}-r${this.epoch.split("-r").length > 1 ? Number(this.epoch.split("-r")[1]) + 1 : 1}`;
    this.#emit("meter_reset", {
      oldEpoch: this.epoch,
      newEpoch,
      totalHours: this.totalHours,
      reason,
      patientId: this.patientId,
    });
    this.epoch = newEpoch;
    this.totalHours = 0;
    this.lastUsageEnd = null;
    return this;
  }

  meterReading() {
    this.#emit("meter_reading", { totalHours: this.totalHours, patientId: this.patientId });
    return this;
  }

  maintenance(minutes) {
    this.#emit("maintenance_started", { patientId: this.patientId, reason: "scheduled" });
    this.advance(minutes);
    this.#emit("maintenance_completed", { patientId: this.patientId });
    return this;
  }

  replacementStage(stage, replacementId) {
    const operation = `replacement_${stage}`;
    this.#emit(operation, { replacementId, patientId: this.patientId });
    return this;
  }

  backupSwitch(active) {
    this.#emit(active ? "backup_activated" : "backup_deactivated", { patientId: this.patientId });
    return this;
  }

  drain() {
    // 按观察时间返回全部已上传事件（缓存中的仍标记 receivedAt=null）。
    return [...this.events].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  }
}
