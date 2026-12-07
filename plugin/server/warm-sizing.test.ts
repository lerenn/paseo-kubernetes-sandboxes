import assert from "node:assert/strict";
import { test } from "node:test";
import { createWarmSizing } from "./warm-sizing.js";

const minute = 60_000;
const bounds = { min: 1, max: 6 };

test("uses fixed sizing within bounds until a complete lead-time sample is available", () => {
  const sizing = createWarmSizing(0);
  sizing.launch("first", "empty", 1);
  assert.deepEqual(sizing.size(bounds, 3, 1), { target: 3, eligible: 1, p90: undefined, demandPerMinute: undefined });
  assert.equal(sizing.size(bounds, 99, 2).target, 6);
  assert.equal(createWarmSizing(0).size(bounds, 0, 0).target, 1);
});

test("uses nearest-rank p90, ceilings fractional demand, and caps a burst", () => {
  const sizing = createWarmSizing(0);
  for (let i = 1; i <= 10; i++) sizing.ready(20 * minute - i * minute / 3, 20 * minute);
  for (let i = 0; i < 9; i++) sizing.launch(String(i), i % 2 ? "hit" : "empty", 20 * minute);
  assert.deepEqual(sizing.size(bounds, 1, 20 * minute), { target: 6, eligible: 9, p90: 3 * minute, demandPerMinute: 1.8 });
  for (let i = 9; i < 100; i++) sizing.launch(String(i), "empty", 20 * minute);
  assert.equal(sizing.size(bounds, 1, 20 * minute).target, 6);
});

test("excludes incompatible and unavailable launches and deduplicates workspace retries", () => {
  const sizing = createWarmSizing(0);
  sizing.ready(0, 3 * minute);
  assert.equal(sizing.launch("hit", "hit", 3 * minute), true);
  assert.equal(sizing.launch("hit", "empty", 3 * minute + 1), false);
  sizing.launch("mount", "incompatible", 3 * minute + 2);
  assert.equal(sizing.launch("mount", "empty", 3 * minute + 3), false);
  sizing.launch("inventory", "unavailable", 3 * minute + 4);
  sizing.launch("empty", "empty", 3 * minute + 5);
  assert.deepEqual(sizing.size(bounds, 1, 3 * minute + 5), { target: 2, eligible: 2, p90: 3 * minute, demandPerMinute: undefined });
});

test("decays demand, waits for sustained lower demand, and returns to fixed sizing when samples expire", () => {
  const sizing = createWarmSizing(0);
  sizing.ready(0, 3 * minute);
  for (let i = 0; i < 10; i++) sizing.launch(String(i), "empty", 3 * minute);
  assert.equal(sizing.size(bounds, 2, 3 * minute).target, 6);
  assert.equal(sizing.size(bounds, 2, 8 * minute).target, 6);
  assert.equal(sizing.size(bounds, 2, 10 * minute - 1).target, 6);
  assert.equal(sizing.size(bounds, 2, 10 * minute).target, 1);
  assert.deepEqual(sizing.size(bounds, 2, 33 * minute), { target: 2, eligible: 0, p90: undefined, demandPerMinute: 0 });
});

test("bounds launch and lead sample memory", () => {
  const sizing = createWarmSizing(0);
  for (let i = 0; i < 4096; i++) assert.equal(sizing.launch(String(i), "hit", 0), true);
  assert.equal(sizing.launch("overflow", "hit", 1), false);
  assert.equal(sizing.launch("new", "hit", 30 * minute), true);
  sizing.ready(0, 30 * minute);
  for (let i = 0; i < 64; i++) sizing.ready(30 * minute - 1, 30 * minute);
  assert.deepEqual(sizing.size(bounds, 1, 30 * minute), { target: 1, eligible: 1, p90: 1, demandPerMinute: 0.2 });
});
