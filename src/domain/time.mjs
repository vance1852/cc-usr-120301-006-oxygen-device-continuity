// 时间与区间工具：全部采用半开区间 [start, end)，时间均为 epoch 毫秒。
export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export function parseTime(value) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`无效时间：${String(value)}`);
  return ms;
}

export function toIso(ms) {
  return new Date(ms).toISOString();
}

export function makeInterval(start, end, meta = {}) {
  return { start, end, ...meta };
}

export function intervalMinutes(interval) {
  return (interval.end - interval.start) / MINUTE_MS;
}

export function intersect(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return start < end ? { start, end } : null;
}

export function intersectMany(intervals, window) {
  const out = [];
  for (const item of intervals) {
    const hit = intersect(item, window);
    if (hit) out.push({ ...item, ...hit });
  }
  return out;
}

// 合并重叠或首尾相接的区间，返回互不相交的并集时间线。
export function mergeUnion(intervals) {
  const sorted = intervals
    .filter((item) => item && item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
    } else {
      merged.push({ start: item.start, end: item.end });
    }
  }
  return merged;
}

export function sumMinutes(intervals) {
  return mergeUnion(intervals).reduce((total, item) => total + intervalMinutes(item), 0);
}

// 从 source 中扣除全部 blockers 覆盖的部分。
export function subtractMany(sourceIntervals, blockers) {
  const blocked = mergeUnion(blockers);
  const pieces = [];
  for (const source of sourceIntervals) {
    let cursor = source.start;
    for (const blocker of blocked) {
      if (blocker.end <= cursor) continue;
      if (blocker.start >= source.end) break;
      if (blocker.start > cursor) pieces.push({ ...source, start: cursor, end: Math.min(blocker.start, source.end) });
      cursor = Math.max(cursor, blocker.end);
      if (cursor >= source.end) break;
    }
    if (cursor < source.end) pieces.push({ ...source, start: cursor, end: source.end });
  }
  return pieces.filter((item) => item.end > item.start);
}

// 返回 window 内未被 covered 覆盖的缺口。
export function gapsWithin(covered, window) {
  const coveredInWindow = mergeUnion(intersectMany(covered, window));
  const gaps = [];
  let cursor = window.start;
  for (const item of coveredInWindow) {
    if (item.start > cursor) gaps.push({ start: cursor, end: item.start });
    cursor = Math.max(cursor, item.end);
  }
  if (cursor < window.end) gaps.push({ start: cursor, end: window.end });
  return gaps.filter((item) => item.end > item.start);
}

// 把带来源的区间切分成互不重叠的切片，每片记录覆盖它的来源索引集合。
export function slicesWithSources(intervals) {
  const boundaries = new Set();
  for (const item of intervals) {
    boundaries.add(item.start);
    boundaries.add(item.end);
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const slices = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i];
    const end = points[i + 1];
    const sources = [];
    for (let index = 0; index < intervals.length; index += 1) {
      const item = intervals[index];
      if (item.start <= start && item.end >= end) sources.push(index);
    }
    if (sources.length) slices.push({ start, end, sources });
  }
  return slices;
}

// 在按 at 升序排列的条目里，找到 at <= time 的最新一条。
export function latestAt(entries, time) {
  let result = null;
  for (const entry of entries) {
    if (entry.at <= time) result = entry;
    else break;
  }
  return result;
}

export function covers(intervals, time) {
  return intervals.some((item) => item.start <= time && time < item.end);
}
