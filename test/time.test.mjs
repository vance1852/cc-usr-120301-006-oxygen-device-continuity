import test from "node:test";
import assert from "node:assert/strict";
import {
  mergeUnion,
  subtractMany,
  gapsWithin,
  slicesWithSources,
  sumMinutes,
  intersect,
} from "../src/domain/time.mjs";

const window = { start: 0, end: 1000 };

test("mergeUnion 合并重叠与相接区间", () => {
  assert.deepEqual(
    mergeUnion([
      { start: 0, end: 100 },
      { start: 50, end: 200 },
      { start: 200, end: 300 },
    ]),
    [{ start: 0, end: 300 }],
  );
  assert.deepEqual(mergeUnion([{ start: 0, end: 10 }, { start: 20, end: 30 }]), [
    { start: 0, end: 10 },
    { start: 20, end: 30 },
  ]);
});

test("subtractMany 扣除阻断区间并保留半开语义", () => {
  const remain = subtractMany([{ start: 0, end: 100 }], [{ start: 30, end: 70 }]);
  assert.deepEqual(remain, [
    { start: 0, end: 30 },
    { start: 70, end: 100 },
  ]);
  assert.deepEqual(subtractMany([{ start: 0, end: 100 }], [{ start: 0, end: 100 }]), []);
});

test("gapsWithin 找出窗口内未覆盖缺口", () => {
  assert.deepEqual(gapsWithin([{ start: 100, end: 400 }, { start: 600, end: 900 }], window), [
    { start: 0, end: 100 },
    { start: 400, end: 600 },
    { start: 900, end: 1000 },
  ]);
});

test("slicesWithSources 标记重叠来源", () => {
  const slices = slicesWithSources([
    { start: 0, end: 100, deviceId: "a" },
    { start: 50, end: 150, deviceId: "b" },
  ]);
  assert.deepEqual(slices, [
    { start: 0, end: 50, sources: [0] },
    { start: 50, end: 100, sources: [0, 1] },
    { start: 100, end: 150, sources: [1] },
  ]);
});

test("sumMinutes 对重叠时间不重复计算", () => {
  assert.equal(
    sumMinutes([
      { start: 0, end: 60_000 },
      { start: 30_000, end: 90_000 },
    ]),
    1.5,
  );
});

test("intersect 半开区间边界不产生零长片段", () => {
  assert.equal(intersect({ start: 0, end: 100 }, { start: 100, end: 200 }), null);
  assert.deepEqual(intersect({ start: 0, end: 100 }, { start: 50, end: 200 }), { start: 50, end: 100 });
});
