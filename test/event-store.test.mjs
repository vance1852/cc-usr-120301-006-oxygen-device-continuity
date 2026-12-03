import test from "node:test";
import assert from "node:assert/strict";
import { EventStore } from "../src/domain/event-store.mjs";

function event(partial) {
  return {
    envelopeId: partial.envelopeId,
    messageId: partial.messageId,
    deviceId: partial.deviceId ?? "d1",
    deviceEpoch: partial.deviceEpoch ?? "e1",
    reportedBy: "actor-1",
    operation: partial.operation ?? "usage_increment",
    sequence: partial.sequence ?? 1,
    observedAt: partial.observedAt,
    receivedAt: partial.receivedAt,
    payload: partial.payload ?? {},
  };
}

test("相同 messageId 重传只产生一份事实", () => {
  const store = new EventStore([
    event({ envelopeId: "env-1", messageId: "m1", observedAt: "2026-12-10T09:00:00Z", receivedAt: "2026-12-10T09:00:05Z" }),
    event({ envelopeId: "env-2", messageId: "m1", observedAt: "2026-12-10T09:00:00Z", receivedAt: "2026-12-10T09:30:00Z" }),
  ]);
  assert.equal(store.all().length, 1);
  assert.equal(store.duplicates.length, 1);
  assert.equal(store.duplicates[0].keptEnvelopeId, "env-1");
});

test("事实按观察时间排序，接收延迟不改变发生顺序", () => {
  const store = new EventStore([
    event({ envelopeId: "env-1", messageId: "m2", observedAt: "2026-12-10T10:00:00Z", receivedAt: "2026-12-10T10:00:00Z" }),
    event({ envelopeId: "env-2", messageId: "m1", observedAt: "2026-12-10T09:00:00Z", receivedAt: "2026-12-10T11:00:00Z" }),
  ]);
  assert.deepEqual(store.all().map((item) => item.messageId), ["m1", "m2"]);
  const late = store.lateArrivals();
  assert.equal(late.length, 1);
  assert.equal(late[0].envelopeId, "env-2");
  assert.ok(late[0].delayMinutes >= 60);
});

test("asOf 之后才接收到的事件对不可见查询隐藏", () => {
  const store = new EventStore(
    [
      event({ envelopeId: "env-1", messageId: "m1", observedAt: "2026-12-10T09:00:00Z", receivedAt: "2026-12-10T09:00:00Z" }),
      event({ envelopeId: "env-2", messageId: "m2", observedAt: "2026-12-10T09:30:00Z", receivedAt: "2026-12-10T15:00:00Z" }),
    ],
    { asOf: "2026-12-10T12:00:00Z" },
  );
  assert.equal(store.visible().length, 1);
  assert.equal(store.stale.length, 1);
});
