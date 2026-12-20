import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishOrder, type PublishPlan } from '../src/engine/publish-order.ts';

type Edge = { from: string; to: string };
const e = (from: string, to: string): Edge => ({ from, to });

// Every edge that is not a closing edge must have its callee published before
// its caller: that is what makes the returned order safe to follow.
function assertPublishable(plan: PublishPlan, ids: string[], edges: Edge[]): void {
  const pos = new Map(plan.order.map((id, i) => [id, i]));
  const closing = new Set(plan.cycles.flatMap((c) => c.closing.map((x) => `${x.from}>${x.to}`)));
  for (const x of edges) {
    if (!ids.includes(x.from) || !ids.includes(x.to) || x.from === x.to) continue;
    if (closing.has(`${x.from}>${x.to}`)) continue;
    assert.ok(pos.get(x.to)! < pos.get(x.from)!, `${x.to} is published before its caller ${x.from}`);
  }
}

test('publishOrder: a called workflow comes before the workflow that calls it', () => {
  const ids = ['a', 'b', 'c'];
  const edges = [e('a', 'b'), e('b', 'c')];
  assert.deepEqual(publishOrder(ids, edges), { order: ['c', 'b', 'a'], cycles: [] });
});

test('publishOrder: workflows without calls come in ID order', () => {
  assert.deepEqual(publishOrder(['c', 'a', 'b'], []), { order: ['a', 'b', 'c'], cycles: [] });
});

test('publishOrder: ties between ready workflows are broken by ID', () => {
  // m and z both wait for nothing once b is out; a calls z only.
  const plan = publishOrder(['z', 'm', 'a', 'b'], [e('a', 'z'), e('m', 'b')]);
  assert.deepEqual(plan.order, ['b', 'm', 'z', 'a']);
});

// A fixed-seed generator (mulberry32), so a failure can be reproduced:
// rand(n) is an integer in [0, n).
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function shuffled<T>(items: T[], seed: number): T[] {
  const rand = rng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('publishOrder: the result does not depend on the order of ids or edges', () => {
  const ids = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'];
  const edges = [e('w1', 'w2'), e('w2', 'w1'), e('w3', 'w1'), e('w4', 'w5'), e('w5', 'w6'), e('w6', 'w4'), e('w4', 'w2')];
  const first = publishOrder(ids, edges);
  assert.equal(first.cycles.length, 2);
  for (let seed = 1; seed <= 20; seed++) {
    assert.deepEqual(publishOrder(shuffled(ids, seed), shuffled(edges, seed * 7)), first);
  }
});

test('publishOrder: edges to unknown workflows, self-calls and repeated IDs are ignored', () => {
  const plan = publishOrder(['b', 'a', 'b'], [e('a', 'gone'), e('gone', 'b'), e('a', 'a'), e('b', 'a'), e('b', 'a')]);
  assert.deepEqual(plan, { order: ['a', 'b'], cycles: [] });
});

test('publishOrder: two workflows that call each other form a circle closed by one edge', () => {
  const ids = ['a', 'b'];
  const edges = [e('a', 'b'), e('b', 'a')];
  const plan = publishOrder(ids, edges);
  assert.deepEqual(plan, { order: ['a', 'b'], cycles: [{ members: ['a', 'b'], closing: [e('a', 'b')] }] });
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a three-way circle needs only one closing edge', () => {
  const ids = ['a', 'b', 'c'];
  const edges = [e('a', 'b'), e('b', 'c'), e('c', 'a')];
  const plan = publishOrder(ids, edges);
  assert.deepEqual(plan, { order: ['a', 'c', 'b'], cycles: [{ members: ['a', 'b', 'c'], closing: [e('a', 'b')] }] });
  assertPublishable(plan, ids, edges);
});

test('publishOrder: two circles sharing a workflow are one circle with two closing edges', () => {
  const ids = ['a', 'b', 'c'];
  const edges = [e('a', 'b'), e('b', 'a'), e('b', 'c'), e('c', 'b')];
  const plan = publishOrder(ids, edges);
  assert.deepEqual(plan, { order: ['a', 'b', 'c'], cycles: [{ members: ['a', 'b', 'c'], closing: [e('a', 'b'), e('b', 'c')] }] });
  assertPublishable(plan, ids, edges);
});

test('publishOrder: two three-way circles through the same workflow close with two edges', () => {
  const ids = ['hub', 'p', 'q', 'x', 'y'];
  const edges = [e('hub', 'p'), e('p', 'q'), e('q', 'hub'), e('hub', 'x'), e('x', 'y'), e('y', 'hub')];
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles.length, 1);
  assert.deepEqual(plan.cycles[0].members, ['hub', 'p', 'q', 'x', 'y']);
  assert.equal(plan.cycles[0].closing.length, 2);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a circle sits between what it calls and what calls it', () => {
  const ids = ['top', 'a', 'b', 'leaf', 'other'];
  const edges = [e('top', 'a'), e('a', 'b'), e('b', 'a'), e('b', 'leaf')];
  const plan = publishOrder(ids, edges);
  assert.deepEqual(plan.order, ['leaf', 'a', 'b', 'other', 'top']);
  assert.deepEqual(plan.cycles, [{ members: ['a', 'b'], closing: [e('a', 'b')] }]);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: separate circles are reported separately, in publish order', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const edges = [e('c', 'd'), e('d', 'c'), e('a', 'b'), e('b', 'a'), e('a', 'c')];
  const plan = publishOrder(ids, edges);
  assert.deepEqual(plan.order, ['c', 'd', 'a', 'b']);
  assert.deepEqual(plan.cycles.map((c) => c.members), [['c', 'd'], ['a', 'b']]);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a circle too large to search exhaustively is published depth first', () => {
  // From the smallest ID, each member goes out after the members it calls; the
  // call back to a member still waiting for its callees is the one cut.
  const ring = Array.from({ length: 20 }, (_, i) => `w${String(i).padStart(2, '0')}`);
  const ids = [...ring, 'leaf'];
  const edges = ring.map((id, i) => e(id, ring[(i + 1) % ring.length])).concat(e('w05', 'leaf'));
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles.length, 1);
  assert.deepEqual(plan.cycles[0].members, ring);
  assert.deepEqual(plan.cycles[0].closing, [e('w19', 'w00')]);
  assert.deepEqual(plan.order, ['leaf', ...[...ring].reverse()]);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a large circle with chords stays publishable after its closing edges', () => {
  const ids = Array.from({ length: 15 }, (_, i) => `n${String(i).padStart(2, '0')}`);
  const edges = ids.map((id, i) => e(id, ids[(i + 1) % ids.length]))
    .concat(ids.map((id, i) => e(id, ids[(i + 4) % ids.length])));
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles.length, 1);
  assertPublishable(plan, ids, edges);
});

// The fewest calls any order of these members can cut, by trying every order.
function bruteForceMinimum(members: string[], edges: Edge[]): number {
  let best = Infinity;
  const permute = (done: string[], rest: string[]): void => {
    if (!rest.length) {
      const pos = new Map(done.map((id, i) => [id, i]));
      const cut = new Set(edges.filter((x) => pos.has(x.from) && pos.has(x.to) && x.from !== x.to && pos.get(x.from)! < pos.get(x.to)!).map((x) => `${x.from}>${x.to}`));
      best = Math.min(best, cut.size);
      return;
    }
    rest.forEach((r, i) => permute([...done, r], [...rest.slice(0, i), ...rest.slice(i + 1)]));
  };
  permute([], members);
  return best;
}

test('publishOrder: on random small graphs each circle is closed by the fewest possible edges', () => {
  const rand = rng(42);
  let circles = 0;
  for (let round = 0; round < 150; round++) {
    const ids = Array.from({ length: 2 + rand(6) }, (_, i) => `w${i}`);
    const edges = Array.from({ length: rand(ids.length * 3) }, () => e(ids[rand(ids.length)], ids[rand(ids.length)]));
    const plan = publishOrder(ids, edges);
    assert.deepEqual([...plan.order].sort(), [...ids].sort(), 'every ID once');
    assertPublishable(plan, ids, edges);
    for (const c of plan.cycles) {
      circles++;
      assert.equal(c.closing.length, bruteForceMinimum(c.members, edges), `round ${round}: ${JSON.stringify(edges)}`);
    }
  }
  assert.ok(circles > 30, 'the random graphs did produce circles');
});

test('publishOrder: closing edges do not depend on edge order when a circle member also calls outside it', () => {
  const ids = ['a', 'b', 'c', 'z'];
  const back = [e('b', 'a'), e('c', 'a')];
  const one = publishOrder(ids, [e('a', 'c'), e('a', 'z'), e('a', 'b'), ...back]);
  const two = publishOrder(ids, [e('a', 'b'), e('a', 'z'), e('a', 'c'), ...back]);
  assert.deepEqual(one, two);
});

// A ring of n workflows plus extra calls that all agree with one publish order,
// so exactly one call (cut -> cut+1) has to be left out.
function ringNeedingOneCut(n: number, cut: number, extra: number, seed: number): { ids: string[]; edges: Edge[] } {
  const ids = Array.from({ length: n }, (_, i) => `w${String(i).padStart(2, '0')}`);
  const order = [...Array.from({ length: cut + 1 }, (_, i) => cut - i), ...Array.from({ length: n - cut - 1 }, (_, i) => n - 1 - i)];
  const pos = new Map(order.map((m, i) => [m, i]));
  const edges = ids.map((id, i) => e(id, ids[(i + 1) % n]));
  const rand = rng(seed);
  while (edges.length < n + extra) {
    const u = rand(n);
    const v = rand(n);
    if (pos.get(v)! < pos.get(u)!) edges.push(e(ids[u], ids[v]));
  }
  return { ids, edges };
}

test('publishOrder: a 13-workflow ring with extra calls is closed by one edge', () => {
  const ids = Array.from({ length: 13 }, (_, i) => `w${String(i).padStart(2, '0')}`);
  const edges = ids.map((id, i) => e(id, ids[(i + 1) % 13])).concat([e('w08', 'w10'), e('w12', 'w03'), e('w12', 'w10')]);
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles[0].closing.length, 1);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a circle of 16 is still searched exhaustively', () => {
  for (let round = 0; round < 10; round++) {
    const { ids, edges } = ringNeedingOneCut(16, (round * 5) % 16, 16, round + 1);
    const plan = publishOrder(ids, edges);
    assert.equal(plan.cycles[0].closing.length, 1, `round ${round}`);
    assertPublishable(plan, ids, edges);
  }
});

test('publishOrder: circles too large to search exhaustively are publishable, and do not depend on input order', () => {
  for (let round = 0; round < 40; round++) {
    const n = 17 + (round % 24);
    const { ids, edges } = ringNeedingOneCut(n, (round * 7) % n, Math.floor(n / 2) + (round % 3) * Math.floor(n / 2), round + 1);
    const plan = publishOrder(ids, edges);
    assert.equal(plan.cycles.length, 1);
    assert.deepEqual([...plan.order].sort(), ids);
    assertPublishable(plan, ids, edges);
    assert.deepEqual(publishOrder(shuffled(ids, round), shuffled(edges, round + 99)), plan, `round ${round}`);
  }
});

test('publishOrder: a very large circle is ordered quickly and without running out of stack', () => {
  const ids = Array.from({ length: 5000 }, (_, i) => `w${String(i).padStart(4, '0')}`);
  const edges = ids.map((id, i) => e(id, ids[(i + 1) % ids.length])).concat(ids.map((id, i) => e(id, ids[(i * 7 + 3) % ids.length])));
  const started = Date.now();
  const plan = publishOrder(ids, edges);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  assert.equal(plan.order.length, ids.length);
  assertPublishable(plan, ids, edges);
});

test('publishOrder: a 17-workflow circle with many calls across it stays publishable', () => {
  // The fewest cuts here is 6 (checked over all 2^17 states); a depth-first
  // order cuts more, and only has to stay publishable.
  const calls = 'w00>w01 w01>w02 w02>w03 w03>w04 w04>w05 w05>w06 w06>w07 w07>w08 w08>w09 w09>w10 w10>w11 w11>w12 w12>w13 '
    + 'w13>w14 w14>w15 w15>w16 w16>w00 w08>w16 w11>w04 w11>w02 w01>w12 w12>w09 w04>w12 w02>w05 w08>w05 w15>w03 w12>w02 '
    + 'w16>w08 w10>w04 w09>w00 w06>w13 w11>w16 w16>w12 w03>w13 w00>w06 w10>w01 w16>w04 w03>w11 w05>w13 w14>w13 w00>w14';
  const edges = calls.split(' ').map((c) => e(c.slice(0, 3), c.slice(4)));
  const ids = Array.from({ length: 17 }, (_, i) => `w${String(i).padStart(2, '0')}`);
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles.length, 1);
  assert.ok(plan.cycles[0].closing.length >= 6);
  assertPublishable(plan, ids, edges);
});
