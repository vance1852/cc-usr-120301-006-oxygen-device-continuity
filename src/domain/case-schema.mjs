// 业务案例（患者、氧疗计划、机器、事件）结构校验，错误信息使用中文并尽量一次性返回。
import { parseTime } from "./time.mjs";

const OPERATIONS = new Set([
  "delivery",
  "setting_reported",
  "setting_confirmed",
  "self_test",
  "usage_increment",
  "alarm_raised",
  "alarm_muted",
  "alarm_cleared",
  "power_interrupted",
  "power_restored",
  "device_offline",
  "device_online",
  "meter_reading",
  "meter_reset",
  "maintenance_started",
  "maintenance_completed",
  "consumable_installed",
  "replacement_started",
  "replacement_delivered",
  "replacement_self_tested",
  "replacement_confirmed",
  "backup_activated",
  "backup_deactivated",
  "eligibility_suspended",
  "eligibility_restored",
  "follow_up_recorded",
  "window_settled",
]);

const DEVICE_OPERATIONS = new Set([
  "setting_reported",
  "setting_confirmed",
  "self_test",
  "usage_increment",
  "alarm_raised",
  "alarm_muted",
  "alarm_cleared",
  "power_interrupted",
  "power_restored",
  "device_offline",
  "device_online",
  "meter_reading",
  "meter_reset",
  "maintenance_started",
  "maintenance_completed",
  "replacement_delivered",
  "replacement_self_tested",
  "replacement_confirmed",
  "backup_activated",
  "backup_deactivated",
]);

function requireString(errors, object, field, label) {
  if (typeof object[field] !== "string" || object[field].length === 0) errors.push(`${label}缺少字段：${field}`);
}

function requireTime(errors, object, field, label) {
  if (!object[field] || Number.isNaN(Date.parse(object[field]))) errors.push(`${label}时间无效：${field}`);
}

export function checkCase(value) {
  const errors = [];
  for (const field of ["caseId", "asOf", "patients", "devices", "plans", "windows", "events"]) {
    if (!(field in value)) errors.push(`缺少字段：${field}`);
  }
  if (errors.length) return errors;
  requireTime(errors, value, "asOf", "案例");
  if (!Array.isArray(value.patients) || !value.patients.length) errors.push("patients 必须为非空数组");
  for (const field of ["devices", "plans", "windows", "events"]) {
    if (!Array.isArray(value[field])) errors.push(`${field} 必须为数组`);
  }
  if (errors.length) return errors;

  const actorIds = new Set();
  for (const actor of value.actors ?? []) {
    requireString(errors, actor, "actorId", "角色");
    requireString(errors, actor, "role", "角色");
    if (actor.actorId) actorIds.add(actor.actorId);
  }
  const patientIds = new Set();
  for (const patient of value.patients) {
    requireString(errors, patient, "patientId", "患者");
    requireString(errors, patient, "label", "患者");
    if (patient.patientId) patientIds.add(patient.patientId);
  }
  const deviceIds = new Set();
  for (const device of value.devices) {
    requireString(errors, device, "deviceId", "设备");
    requireString(errors, device, "kind", "设备");
    requireString(errors, device, "epoch", "设备");
    requireTime(errors, device, "registeredAt", "设备");
    if (deviceIds.has(device.deviceId)) errors.push(`设备标识重复：${device.deviceId}`);
    deviceIds.add(device.deviceId);
  }

  for (const plan of value.plans) {
    requireString(errors, plan, "planId", "氧疗计划");
    requireString(errors, plan, "patientId", "氧疗计划");
    if (plan.patientId && !patientIds.has(plan.patientId)) errors.push(`计划引用未知患者：${plan.patientId}`);
    for (const segment of plan.segments ?? []) {
      requireTime(errors, segment, "startAt", "计划片段");
      if (segment.endAt != null) requireTime(errors, segment, "endAt", "计划片段");
      if (typeof segment.minFlowLpm !== "number" || typeof segment.maxFlowLpm !== "number") {
        errors.push("计划片段必须声明 minFlowLpm/maxFlowLpm 数值范围");
      }
      if (typeof segment.minConcentrationPct !== "number" || typeof segment.maxConcentrationPct !== "number") {
        errors.push("计划片段必须声明 minConcentrationPct/maxConcentrationPct 数值范围");
      }
    }
  }
  for (const binding of value.bindings ?? []) {
    requireString(errors, binding, "patientId", "绑定");
    requireString(errors, binding, "deviceId", "绑定");
    requireTime(errors, binding, "startAt", "绑定");
    if (binding.endAt != null) requireTime(errors, binding, "endAt", "绑定");
    if (binding.patientId && !patientIds.has(binding.patientId)) errors.push(`绑定引用未知患者：${binding.patientId}`);
    if (binding.deviceId && !deviceIds.has(binding.deviceId)) errors.push(`绑定引用未知设备：${binding.deviceId}`);
  }
  for (const consumable of value.consumables ?? []) {
    requireString(errors, consumable, "consumableId", "耗材");
    requireString(errors, consumable, "deviceId", "耗材");
    requireTime(errors, consumable, "installedAt", "耗材");
    requireTime(errors, consumable, "expireAt", "耗材");
    if (consumable.deviceId && !deviceIds.has(consumable.deviceId)) errors.push(`耗材引用未知设备：${consumable.deviceId}`);
  }
  for (const window of value.windows) {
    requireString(errors, window, "windowId", "结算窗口");
    requireString(errors, window, "patientId", "结算窗口");
    requireTime(errors, window, "startAt", "结算窗口");
    requireTime(errors, window, "endAt", "结算窗口");
    if (window.patientId && !patientIds.has(window.patientId)) errors.push(`窗口引用未知患者：${window.patientId}`);
  }
  for (const followUp of value.followUps ?? []) {
    requireString(errors, followUp, "followUpId", "随访");
    requireString(errors, followUp, "patientId", "随访");
    requireTime(errors, followUp, "dueAt", "随访");
    if (followUp.patientId && !patientIds.has(followUp.patientId)) errors.push(`随访引用未知患者：${followUp.patientId}`);
  }

  const envelopeIds = new Set();
  const messageById = new Map();
  for (const event of value.events) {
    const label = `事件 ${event.envelopeId ?? "?"}`;
    requireString(errors, event, "envelopeId", "事件");
    requireString(errors, event, "messageId", "事件");
    requireString(errors, event, "operation", "事件");
    requireTime(errors, event, "observedAt", label);
    requireTime(errors, event, "receivedAt", label);
    if (event.envelopeId) {
      if (envelopeIds.has(event.envelopeId)) errors.push(`接收封装重复：${event.envelopeId}`);
      envelopeIds.add(event.envelopeId);
    }
    if (event.operation && !OPERATIONS.has(event.operation)) errors.push(`未知事件类型：${event.operation}`);
    const isDeviceEvent = DEVICE_OPERATIONS.has(event.operation);
    if (isDeviceEvent) {
      if (!deviceIds.has(event.deviceId)) errors.push(`${label}引用未知设备：${event.deviceId}`);
    } else if (event.deviceId != null && !deviceIds.has(event.deviceId)) {
      errors.push(`${label}引用未知设备：${event.deviceId}`);
    }
    if (actorIds.size && event.reportedBy && !actorIds.has(event.reportedBy)) {
      errors.push(`${label}引用未知报告方：${event.reportedBy}`);
    }
    if (typeof event.sequence !== "number") errors.push(`${label}缺少代际内 sequence`);
    if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) {
      errors.push(`${label}payload 必须为对象`);
    }
    // 相同 messageId 允许重传（同一设备同一代次）；跨设备/跨代次同号属于身份冲突。
    const previous = messageById.get(event.messageId);
    if (previous) {
      const sameIdentity =
        previous.deviceId === (event.deviceId ?? null) && previous.deviceEpoch === (event.deviceEpoch ?? null);
      if (!sameIdentity) errors.push(`${label}的 messageId ${event.messageId} 与不同设备/代次的既有事实冲突`);
    } else {
      messageById.set(event.messageId, { deviceId: event.deviceId ?? null, deviceEpoch: event.deviceEpoch ?? null });
    }
  }
  return errors;
}

export { OPERATIONS };
