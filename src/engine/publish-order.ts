// The order to publish workflows in. n8n refuses to publish a workflow whose
// Execute Workflow node points at a workflow that is not published yet, so a
// called workflow goes before its callers. Workflows that call each other in a
// circle cannot all go first: each circle names the calls ("closing" edges) to
// leave out on a first pass: as few as possible for circles of up to 16
// workflows, and a depth-first choice for larger ones.
//
// Pure: no files, no network, no store. Output depends only on the set of IDs
// and edges, never on their input order: every tie is broken by ID.

export interface PublishPlan { order: string[]; cycles: { members: string[]; closing: { from: string; to: string }[] }[]; }

// Up to this many workflows in one circle, the closing edges come from an
// exhaustive search (2^n states, about 10-20 ms at 16), so they are the
// fewest possible. Larger circles are rare and are published depth first:
// always publishable, in near-linear time, but they may cut more calls than
// needed.
const EXACT_LIMIT = 16;

export function publishOrder(ids: string[], edges: { from: string; to: string }[]): PublishPlan {
  const names = [...new Set(ids)].sort();
  const index = new Map(names.map((id, i) => [id, i]));
  // calls[i]: the workflows i calls. Unknown endpoints and self-calls are dropped:
  // neither can hold up a publish.
  const calls: Set<number>[] = names.map(() => new Set());
  for (const { from, to } of edges) {
    const f = index.get(from);
    const t = index.get(to);
    if (f !== undefined && t !== undefined && f !== t) calls[f].add(t);
  }

  const comps = stronglyConnected(calls);
  const compOf = new Array<number>(names.length);
  comps.forEach((members, c) => { for (const m of members) compOf[m] = c; });

  // Kahn's algorithm on the circles-collapsed graph: a group is ready once every
  // group it calls is published. Among ready groups the smallest ID goes first
  // (members are indexes into the sorted names, so the smallest index is it).
  const waitingOn = comps.map(() => new Set<number>());
  const calledBy = comps.map(() => new Set<number>());
  names.forEach((_, f) => {
    for (const t of calls[f]) {
      if (compOf[f] === compOf[t]) continue;
      waitingOn[compOf[f]].add(compOf[t]);
      calledBy[compOf[t]].add(compOf[f]);
    }
  });
  const key = comps.map((members) => Math.min(...members));
  const ready = comps.map((_, c) => c).filter((c) => waitingOn[c].size === 0);
  const order: string[] = [];
  const cycles: PublishPlan['cycles'] = [];
  while (ready.length) {
    ready.sort((a, b) => key[a] - key[b]);
    const c = ready.shift()!;
    const members = [...comps[c]].sort((a, b) => a - b);
    if (members.length === 1) {
      order.push(names[members[0]]);
    } else {
      const seq = orderCircle(members, calls);
      order.push(...seq.map((m) => names[m]));
      cycles.push({ members: members.map((m) => names[m]), closing: closingEdges(seq, calls).map(([f, t]) => ({ from: names[f], to: names[t] })) });
    }
    for (const caller of calledBy[c]) {
      waitingOn[caller].delete(c);
      if (waitingOn[caller].size === 0) ready.push(caller);
    }
  }
  return { order, cycles };
}

// Tarjan's strongly connected components, iterative so a long chain of calls
// cannot overflow the stack.
function stronglyConnected(calls: Set<number>[]): number[][] {
  const n = calls.length;
  const idx = new Array<number>(n).fill(-1);
  const low = new Array<number>(n).fill(0);
  const onStack = new Array<boolean>(n).fill(false);
  const stack: number[] = [];
  const comps: number[][] = [];
  let next = 0;
  for (let root = 0; root < n; root++) {
    if (idx[root] !== -1) continue;
    const work: { v: number; it: Iterator<number> }[] = [{ v: root, it: calls[root].values() }];
    idx[root] = low[root] = next++;
    stack.push(root);
    onStack[root] = true;
    while (work.length) {
      const top = work[work.length - 1];
      const step = top.it.next();
      if (!step.done) {
        const w = step.value;
        if (idx[w] === -1) {
          idx[w] = low[w] = next++;
          stack.push(w);
          onStack[w] = true;
          work.push({ v: w, it: calls[w].values() });
        } else if (onStack[w]) {
          low[top.v] = Math.min(low[top.v], idx[w]);
        }
        continue;
      }
      work.pop();
      if (work.length) low[work[work.length - 1].v] = Math.min(low[work[work.length - 1].v], low[top.v]);
      if (low[top.v] === idx[top.v]) {
        const comp: number[] = [];
        let w: number;
        do { w = stack.pop()!; onStack[w] = false; comp.push(w); } while (w !== top.v);
        comps.push(comp);
      }
    }
  }
  return comps;
}

// The order inside one circle. A call is cut ("closing") when its caller is
// published before its callee, so the best order cuts the fewest calls.
function orderCircle(members: number[], calls: Set<number>[]): number[] {
  return members.length <= EXACT_LIMIT ? exactOrder(members, calls) : depthFirstOrder(members, calls);
}

// Exhaustive search over which members are already published. cost[S] is the
// fewest calls still to cut once the members in bitmask S are out. Rebuilding
// the order picks, at each step, the smallest-ID member that keeps the optimum,
// so the result is the first optimal order by ID.
function exactOrder(members: number[], calls: Set<number>[]): number[] {
  const k = members.length;
  // callersOf[j]: bitmask of the members that call member j.
  const callersOf = members.map((m) => members.reduce((mask, c, i) => (calls[c].has(m) ? mask | (1 << i) : mask), 0));
  const full = (1 << k) - 1;
  const cost = new Int32Array(1 << k);
  for (let s = full - 1; s >= 0; s--) {
    let best = Infinity;
    for (let j = 0; j < k; j++) {
      if (s & (1 << j)) continue;
      best = Math.min(best, popcount(callersOf[j] & s) + cost[s | (1 << j)]);
    }
    cost[s] = best;
  }
  const seq: number[] = [];
  for (let s = 0; s !== full;) {
    const j = members.findIndex((_, i) => !(s & (1 << i)) && popcount(callersOf[i] & s) + cost[s | (1 << i)] === cost[s]);
    seq.push(members[j]);
    s |= 1 << j;
  }
  return seq;
}

// Depth first from the smallest ID, callees in ID order: a member goes out
// once every member it calls has gone out or is still waiting further up the
// path. Only calls back up the path are cut. Every member of a circle can be
// reached from any other, so one pass from the first reaches them all.
// Iterative, so a long circle cannot overflow the stack.
function depthFirstOrder(members: number[], calls: Set<number>[]): number[] {
  const inCircle = new Set(members);
  const callees = (m: number): number[] => [...calls[m]].filter((t) => inCircle.has(t)).sort((a, b) => a - b);
  const seen = new Set([members[0]]);
  const path = [{ m: members[0], next: callees(members[0]), i: 0 }];
  const seq: number[] = [];
  while (path.length) {
    const top = path[path.length - 1];
    if (top.i < top.next.length) {
      const t = top.next[top.i++];
      if (!seen.has(t)) {
        seen.add(t);
        path.push({ m: t, next: callees(t), i: 0 });
      }
      continue;
    }
    path.pop();
    seq.push(top.m);
  }
  return seq;
}

// The calls inside the circle whose caller comes before its callee in seq.
function closingEdges(seq: number[], calls: Set<number>[]): [number, number][] {
  const pos = new Map(seq.map((m, i) => [m, i]));
  const out: [number, number][] = [];
  for (const f of seq) {
    // Only calls inside the circle: a callee outside it has no position here.
    const inside = [...calls[f]].filter((t) => pos.has(t)).sort((a, b) => pos.get(a)! - pos.get(b)!);
    for (const t of inside) if (pos.get(f)! < pos.get(t)!) out.push([f, t]);
  }
  return out;
}

function popcount(x: number): number {
  let c = 0;
  for (let v = x; v; v &= v - 1) c++;
  return c;
}
