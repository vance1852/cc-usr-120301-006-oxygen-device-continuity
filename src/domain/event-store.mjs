// 事件入库：按 messageId 去重、按 observedAt 排序，暴露按设备/患者/类型查询。
import { parseTime } from "./time.mjs";

function normalize(event) {
  return {
    envelopeId: event.envelopeId,
    messageId: event.messageId,
    deviceId: event.deviceId ?? null,
    deviceEpoch: event.deviceEpoch ?? null,
    reportedBy: event.reportedBy ?? null,
    operation: event.operation,
    sequence: event.sequence,
    observedAt: parseTime(event.observedAt),
    receivedAt: parseTime(event.receivedAt),
    payload: event.payload ?? {},
  };
}

export class EventStore {
  constructor(events, { asOf = null } = {}) {
    this.asOf = asOf ? parseTime(asOf) : null;
    const byMessage = new Map();
    const duplicates = [];
    const stale = [];
    for (const raw of events) {
      const event = normalize(raw);
      const existing = byMessage.get(event.messageId);
      if (existing) {
        // 相同 messageId 是传输重试：保留首达事实，重复件只登记不产生第二份事实。
        duplicates.push({
          messageId: event.messageId,
          keptEnvelopeId: existing.envelopeId,
          duplicateEnvelopeId: event.envelopeId,
          sameDevice: existing.deviceId === event.deviceId && existing.deviceEpoch === event.deviceEpoch,
        });
        continue;
      }
      byMessage.set(event.messageId, event);
      if (this.asOf != null && event.receivedAt > this.asOf) {
        stale.push({ envelopeId: event.envelopeId, operation: event.operation, receivedAt: event.receivedAt });
      }
    }
    this.duplicates = duplicates;
    this.stale = stale;
    // 事实时间线按设备观察时间排序；接收延迟不改变发生顺序。
    this.facts = [...byMessage.values()].sort((a, b) => a.observedAt - b.observedAt || a.sequence - b.sequence);
  }

  all() {
    return this.facts;
  }

  visible() {
    if (this.asOf == null) return this.facts;
    return this.facts.filter((event) => event.receivedAt <= this.asOf);
  }

  byDevice(deviceId) {
    return this.visible().filter((event) => event.deviceId === deviceId);
  }

  byPatient(patientId) {
    return this.visible().filter((event) => event.payload?.patientId === patientId);
  }

  byOperation(operation, deviceId = null) {
    return this.visible().filter(
      (event) => event.operation === operation && (deviceId == null || event.deviceId === deviceId),
    );
  }

  lateArrivals() {
    // 观察时间与接收时间相差超过 5 分钟视为延迟上传（设备可能离线缓存）。
    return this.visible()
      .filter((event) => event.receivedAt - event.observedAt > 5 * 60_000)
      .map((event) => ({
        envelopeId: event.envelopeId,
        deviceId: event.deviceId,
        operation: event.operation,
        observedAt: event.observedAt,
        receivedAt: event.receivedAt,
        delayMinutes: Math.round((event.receivedAt - event.observedAt) / 60_000),
      }));
  }
}
