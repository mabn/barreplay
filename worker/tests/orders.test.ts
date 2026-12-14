// The replay viewer's player orders layer (src/summary/orders.ts): which of
// a watched player's orders are still drawn at a moment, and why the rest
// are not.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Demo, DemoCommand } from "../src/summary/demo";
import { CMD, ORDER_WINDOW_SEC, orderAlpha, ordersAt, playerOrders, type OrderWorld } from "../src/summary/orders";

const SHIFT = 32;

function demoOf(commands: Partial<DemoCommand>[], selects: [number, number[]][] = []): Demo {
  return {
    commands: commands.map(c => ({ f: 0, player: 1, id: CMD.move, opts: 0, params: [], units: [7], ...c })),
    selectHistory: new Map([[1, selects.map(([f, units]) => ({ f, units }))]]),
  } as unknown as Demo;
}

// A map where units stand where `units` says and nothing else exists.
function world(units: Record<number, [number, number]>, built: [number, number, number][] = []): OrderWorld {
  return {
    pos: id => units[id] ?? null,
    builtAt: (def, x, z, reach) => built.some(([d, bx, bz]) => d === def && Math.hypot(bx - x, bz - z) <= reach),
  };
}

const move = (f: number, x: number, z: number, opts = 0, units = [7]) => ({ f, id: CMD.move, opts, params: [x, 0, z], units });

test('orders show for the last 10 seconds, fading out at the end', () => {
  const po = playerOrders(demoOf([move(100, 1000, 1000)])).get(1);
  const w = world({ 7: [0, 0] });
  assert.equal(ordersAt(po, 90, w).units.length, 0, 'not before it was given');
  assert.equal(ordersAt(po, 100, w).units[0].orders.length, 1);
  assert.equal(ordersAt(po, 100 + ORDER_WINDOW_SEC * 30 - 1, w).units.length, 1);
  assert.equal(ordersAt(po, 100 + ORDER_WINDOW_SEC * 30 + 1, w).units.length, 0, 'never longer than the window');
  assert.equal(orderAlpha(100, 100), 1);
  assert.ok(orderAlpha(100, 100 + 9 * 30) < 1 && orderAlpha(100, 100 + 9 * 30) > 0);
  assert.equal(orderAlpha(100, 100 + 10 * 30), 0);
});

test('a new order replaces the queue, Shift adds to it, Stop clears it', () => {
  const w = world({ 7: [0, 0] });
  const po = playerOrders(demoOf([
    move(10, 1000, 0),
    move(20, 2000, 0, SHIFT),
    move(30, 3000, 0, SHIFT),
    move(40, 500, 500),
    { f: 60, id: CMD.stop, params: [] },
  ])).get(1);
  assert.deepEqual(ordersAt(po, 35, w).units[0].orders.map(o => o.x), [1000, 2000, 3000]);
  assert.deepEqual(ordersAt(po, 45, w).units[0].orders.map(o => o.x), [500], 'a new order replaced them');
  assert.equal(ordersAt(po, 65, w).units.length, 0, 'stop clears');
});

test('an inserted order joins the queue', () => {
  const po = playerOrders(demoOf([
    move(10, 1000, 0),
    { f: 20, id: CMD.insert, opts: 0, params: [0, CMD.move, 0, 4000, 0, 0] },
  ])).get(1);
  assert.deepEqual(ordersAt(po, 25, world({ 7: [0, 0] })).units[0].orders.map(o => o.x), [1000, 4000]);
});

test('a waypoint the unit has reached is behind it', () => {
  const po = playerOrders(demoOf([move(10, 1000, 0), move(20, 2000, 0, SHIFT)])).get(1);
  assert.deepEqual(ordersAt(po, 30, world({ 7: [1010, 20] })).units[0].orders.map(o => o.x), [2000]);
  assert.equal(ordersAt(po, 30, world({ 7: [1990, 0] })).units.length, 0, 'both reached: nothing left');
});

test('an attack ends with its target, a build with the building', () => {
  const po = playerOrders(demoOf([
    { f: 10, id: CMD.attack, params: [99] },
    { f: 10, id: -42, params: [600, 0, 600, 1], units: [8] },
  ])).get(1);
  const both = ordersAt(po, 20, world({ 7: [0, 0], 8: [0, 0], 99: [300, 300] }));
  assert.equal(both.units.length, 2);
  assert.equal(both.units.find(u => u.unit === 8)!.orders[0].def, 42);
  const after = ordersAt(po, 20, world({ 7: [0, 0], 8: [0, 0] }, [[42, 610, 600]]));
  assert.equal(after.units.length, 0, 'target gone and building placed');
});

test('patrols and area orders last the window; state switches draw nothing', () => {
  const po = playerOrders(demoOf([
    { f: 10, id: CMD.patrol, params: [0, 0, 0] },
    { f: 10, id: CMD.reclaim, params: [500, 0, 500, 200], units: [8] },
    { f: 10, id: 45 /* fire state */, params: [2], units: [9] },
  ])).get(1);
  const v = ordersAt(po, 200, world({ 7: [0, 0], 8: [500, 500], 9: [0, 0] }));
  assert.deepEqual(v.units.map(u => u.unit).sort(), [7, 8]);
  assert.equal(v.units.find(u => u.unit === 8)!.orders[0].r, 200);
});

test('the selection is the last change, minus units no longer on the map; AI orders are not the player\'s', () => {
  const po = playerOrders(demoOf([{ f: 10, ai: 0, params: [0, 0, 0] }], [[5, [1, 2]], [50, [2, 3]]])).get(1);
  const w = world({ 2: [0, 0], 3: [0, 0], 7: [0, 0] });
  assert.deepEqual(ordersAt(po, 20, w).selected, [2]);
  assert.deepEqual(ordersAt(po, 60, w).selected, [2, 3]);
  assert.equal(ordersAt(po, 20, w).units.length, 0);
});

test('only an area order has a radius: a fight or move line drag is not one', () => {
  const po = playerOrders(demoOf([
    { f: 10, id: CMD.fight, params: [1000, 0, 1000, 3000, 0, 1200], units: [7] },
    { f: 10, id: CMD.move, params: [1000, 0, 1000, 2500], units: [8] },
  ])).get(1);
  const v = ordersAt(po, 20, world({ 7: [0, 0], 8: [0, 0] }));
  for (const u of v.units) assert.equal(u.orders[0].r, undefined, `unit ${u.unit}`);
});
