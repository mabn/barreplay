// The replay viewer's PLAYER ORDERS layer: what one watched player had
// selected and the orders they gave, drawn on the map for the last
// ORDER_WINDOW_SEC seconds. Captures hold neither — the selection and the
// orders are inputs, and only the demo's packet stream carries them — so the
// viewer downloads the demo (demo.ts) the first time a player is watched and
// asks this module what to draw at each moment.
//
// Nothing here knows the map: what an order has become (the units got there,
// the target died, the building went up) is asked of the caller through
// OrderWorld, which the viewer answers from the frame it is showing. That
// keeps the rules testable without a capture.
import { fetchDemo, type Demo } from "./demo";

/** Orders are shown for at most this long after they were given. */
export const ORDER_WINDOW_SEC = 10;
/** ...fading out over the last this many seconds of it. */
export const ORDER_FADE_SEC = 2;
/** A unit this close to a move/fight point (elmos) has got there. Groups
 * spread out round the point they were sent to, so it is generous. */
export const ORDER_REACH = 96;
/** A building of the ordered def this close to a build order's point is that
 * order carried out. */
export const BUILD_REACH = 48;

/** CMD_* ids drawn on the map (Recoil's Sim/Units/CommandAI/Command.h). */
export const CMD = {
  stop: 0, insert: 1, move: 10, patrol: 15, fight: 16, attack: 20, areaAttack: 21,
  guard: 25, repair: 40, loadUnits: 75, loadOnto: 76, unloadUnits: 80, unloadUnit: 81,
  reclaim: 90, dgun: 105, restore: 110, resurrect: 125, capture: 130,
} as const;
const OPT_SHIFT = 32;

/** Order colours as the engine draws command queues (Recoil's cmdcolors),
 * build orders green. */
export const ORDER_COLORS: Record<string, string> = {
  move: "#80ff80", fight: "#8080ff", patrol: "#4d4dff", attack: "#ff3333",
  guard: "#4d4dff", repair: "#4dffff", reclaim: "#ff33ff", build: "#00ff00",
  resurrect: "#3399ff", load: "#4dffff", unload: "#ffff00", dgun: "#ffff66",
  restore: "#33cc33", capture: "#ffcc33",
};

const KIND: Record<number, string> = {
  [CMD.move]: "move", [CMD.patrol]: "patrol", [CMD.fight]: "fight", [CMD.attack]: "attack",
  [CMD.areaAttack]: "attack", [CMD.guard]: "guard", [CMD.repair]: "repair",
  [CMD.loadUnits]: "load", [CMD.loadOnto]: "load", [CMD.unloadUnits]: "unload",
  [CMD.unloadUnit]: "unload", [CMD.reclaim]: "reclaim", [CMD.dgun]: "dgun",
  [CMD.restore]: "restore", [CMD.resurrect]: "resurrect", [CMD.capture]: "capture",
};

/** One order as the layer draws it. Exactly one of (x, z) or target is set:
 * a point (r > 0 makes it an area), or a unit. */
export interface Order {
  f: number;
  kind: string;
  /** Set for a build order: the unit def it builds. */
  def?: number;
  x?: number; z?: number; r?: number;
  /** Build facing, 0..3. */
  facing?: number;
  target?: number;
}

export interface PlayerOrders {
  /** Selection changes, in frame order. */
  selects: { f: number; units: number[] }[];
  /** The orders that can be drawn, in frame order, each with the units it
   * went to. */
  orders: { f: number; stop: boolean; queued: boolean; order: Order | null; units: number[] }[];
}

/** What the layer needs to know about the map at the moment being drawn. */
export interface OrderWorld {
  /** Where a unit is now; null when it is not on the map. */
  pos(unit: number): [number, number] | null;
  /** Whether a unit of this def stands within `reach` of (x, z) now. */
  builtAt(def: number, x: number, z: number, reach: number): boolean;
}

/** What to draw for one unit: where it is and the orders still ahead of it. */
export interface UnitOrders {
  unit: number;
  x: number; z: number;
  orders: Order[];
}

export interface OrdersView {
  /** The units selected now that are on the map. */
  selected: number[];
  /** Per unit, the orders still standing; an order shared by many units is
   * the same object in each list, so a caller can draw its marker once. */
  units: UnitOrders[];
}

/** loadPlayerOrders downloads and reads the game's demo (through the
 * viewer's BAR API proxy, `api`) and returns every player's selections and
 * orders. */
export async function loadPlayerOrders(api: string, gameId: string): Promise<Map<number, PlayerOrders>> {
  const { demo } = await fetchDemo(api, gameId);
  return playerOrders(demo);
}

/** playerOrders sorts a demo's selections and orders by player. AI orders
 * are left out: an AI is not somebody to watch. A player's own widgets
 * (area mex, build lines) send theirs as AI commands too, and those count. */
export function playerOrders(demo: Demo): Map<number, PlayerOrders> {
  const out = new Map<number, PlayerOrders>();
  const of = (p: number) => {
    let o = out.get(p);
    if (!o) out.set(p, (o = { selects: [], orders: [] }));
    return o;
  };
  for (const [p, list] of demo.selectHistory) of(p).selects.push(...list);
  for (const c of demo.commands) {
    if (c.ai !== undefined) continue;
    let { id, opts, params } = c;
    let queued = (opts & OPT_SHIFT) !== 0;
    // CMD_INSERT carries an order to put into the queue: [position, id,
    // options, ...params]. It goes into the queue rather than replacing it.
    if (id === CMD.insert) {
      if (params.length < 3) continue;
      id = params[1];
      opts = params[2];
      params = params.slice(3);
      queued = true;
    }
    if (id === CMD.stop) {
      of(c.player).orders.push({ f: c.f, stop: true, queued: false, order: null, units: c.units });
      continue;
    }
    const order = toOrder(c.f, id, params);
    if (order) of(c.player).orders.push({ f: c.f, stop: false, queued, order, units: c.units });
  }
  return out;
}

const NO_AREA = new Set(["move", "fight", "patrol", "guard"]);

function toOrder(f: number, id: number, params: number[]): Order | null {
  if (id < 0) {
    // Build: x, y, z, facing. A build order with no point is a factory's.
    if (params.length < 3) return null;
    return { f, kind: "build", def: -id, x: params[0], z: params[2], facing: params[3] ?? 0 };
  }
  const kind = KIND[id];
  if (!kind) return null; // a state switch (fire at will, on/off, ...): nothing to draw
  if (params.length === 1) return { f, kind, target: params[0] };
  if (params.length >= 3) {
    const o: Order = { f, kind, x: params[0], z: params[2] };
    // An area order is exactly x, y, z, radius. Move, fight and patrol have
    // no area: their longer forms (a line drag sends 6 numbers, the second
    // point) would otherwise read as a radius thousands of elmos wide.
    if (params.length === 4 && params[3] > 0 && !NO_AREA.has(kind)) o.r = params[3];
    return o;
  }
  return null;
}

/** ordersAt returns what to draw at sim frame `f`: the selection, and the
 * orders given in the last ORDER_WINDOW_SEC seconds that are still standing.
 * An order goes before that when it is plainly over: a new order not queued
 * replaced it, Stop cleared it, the unit got there, its target is gone, or
 * the building it asked for is up. Patrols and area orders have no end the
 * layer can see and last the whole window. */
export function ordersAt(po: PlayerOrders | undefined, f: number, world: OrderWorld): OrdersView {
  const view: OrdersView = { selected: [], units: [] };
  if (!po) return view;
  // The selection: the last change at or before f.
  const s = lastAtOrBefore(po.selects, f);
  if (s) for (const u of s.units) if (world.pos(u)) view.selected.push(u);

  // Replay the window's orders into a queue per unit.
  const from = f - ORDER_WINDOW_SEC * 30;
  const queues = new Map<number, Order[]>();
  let i = firstAfter(po.orders, from);
  for (; i < po.orders.length && po.orders[i].f <= f; i++) {
    const o = po.orders[i];
    for (const u of o.units) {
      if (o.stop) { queues.delete(u); continue; }
      const q = o.queued ? queues.get(u) : undefined;
      if (q) q.push(o.order!);
      else queues.set(u, [o.order!]);
    }
  }

  for (const [unit, queue] of queues) {
    const at = world.pos(unit);
    if (!at) continue;
    const left = standing(queue, at, world);
    if (left.length) view.units.push({ unit, x: at[0], z: at[1], orders: left });
  }
  return view;
}

// standing drops what is over from the front of one unit's queue (and any
// build already up or target already gone anywhere in it).
function standing(queue: Order[], at: [number, number], world: OrderWorld): Order[] {
  // The unit has got to the LAST point it is near; everything up to it is
  // behind it.
  let reached = -1;
  queue.forEach((o, k) => {
    if (o.x === undefined || o.r || o.kind === "patrol") return;
    if (o.kind !== "move" && o.kind !== "fight" && o.kind !== "unload") return;
    if (Math.hypot(o.x - at[0], o.z! - at[1]) <= ORDER_REACH) reached = k;
  });
  return queue.slice(reached + 1).filter(o => {
    if (o.target !== undefined) {
      // A feature (a wreck being reclaimed) is not on the map the capture
      // draws, so an order on one stands; a unit target that has gone is
      // over. Feature ids start past the unit id range.
      if (o.target >= MAX_UNIT_ID) return true;
      return !!world.pos(o.target);
    }
    if (o.kind === "build") return !world.builtAt(o.def!, o.x!, o.z!, BUILD_REACH);
    return true;
  });
}

/** Unit ids are below this; Recoil numbers features from MAX_UNITS up. */
export const MAX_UNIT_ID = 32000;

/** orderAlpha: how strongly to draw an order given at `given`, seen at `f`. */
export function orderAlpha(given: number, f: number): number {
  const age = (f - given) / 30;
  const fadeFrom = ORDER_WINDOW_SEC - ORDER_FADE_SEC;
  if (age <= fadeFrom) return 1;
  return Math.max(0, (ORDER_WINDOW_SEC - age) / ORDER_FADE_SEC);
}

function lastAtOrBefore<T extends { f: number }>(list: T[], f: number): T | undefined {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].f <= f) lo = mid + 1; else hi = mid;
  }
  return lo > 0 ? list[lo - 1] : undefined;
}

function firstAfter<T extends { f: number }>(list: T[], f: number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].f <= f) lo = mid + 1; else hi = mid;
  }
  return lo;
}
