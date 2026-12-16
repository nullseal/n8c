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

// A fixed-seed shuffle, so a failure can be reproduced.
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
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

test('publishOrder: a circle too large to search exhaustively still closes a ring with one edge', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `w${String(i).padStart(2, '0')}`);
  const edges = ids.map((id, i) => e(id, ids[(i + 1) % ids.length]));
  const plan = publishOrder(ids, edges);
  assert.equal(plan.cycles.length, 1);
  assert.deepEqual(plan.cycles[0].members, ids);
  assert.deepEqual(plan.cycles[0].closing, [e('w00', 'w01')]);
  assert.deepEqual(plan.order, ['w00', ...ids.slice(1).reverse()]);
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
  let seed = 42;
  const rand = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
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
