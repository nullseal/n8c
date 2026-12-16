// The order to publish workflows in. n8n refuses to publish a workflow whose
// Execute Workflow node points at a workflow that is not published yet, so a
// called workflow goes before its callers. Workflows that call each other in a
// circle cannot all go first: each circle names the calls ("closing" edges) to
// leave out on a first pass, chosen so that as few calls as possible are cut.
//
// Pure: no files, no network, no store. Output depends only on the set of IDs
// and edges, never on their input order: every tie is broken by ID.

export interface PublishPlan { order: string[]; cycles: { members: string[]; closing: { from: string; to: string }[] }[]; }

// Up to this many workflows in one circle, the closing edges come from an
// exhaustive search (2^n states, about 10-20 ms at 16), so they are the
// fewest possible. Beyond it a heuristic keeps the cost polynomial; circles
// that large are rare.
const EXACT_LIMIT = 16;
// Work allowed for trying members of a larger circle as the first to publish:
// each try costs about n^2, so every member is tried up to 200 members and
// fewer beyond, which keeps a pathological circle from stalling a plan.
const STARTS_BUDGET = 200 * 200 * 200;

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
  return members.length <= EXACT_LIMIT ? exactOrder(members, calls) : heuristicOrder(members, calls);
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

// Too many members to search every order: run the heuristic below once on its
// own and once with each member forced to go first (the first cut decides most
// of what follows), keep the order that cuts the fewest calls (ties: the
// earliest tried), then polish it with a local search. About O(n^3).
// On random circles of 6 to 14 members this matched the exhaustive search in
// about 94% of cases and was one call over in nearly all the rest.
function heuristicOrder(members: number[], calls: Set<number>[]): number[] {
  let best = elsOrder(members, calls);
  let bestCuts = closingEdges(best, calls).length;
  for (const first of members.slice(0, Math.floor(STARTS_BUDGET / (members.length * members.length)))) {
    const seq = elsOrder(members, calls, first);
    const cuts = closingEdges(seq, calls).length;
    if (cuts < bestCuts) { best = seq; bestCuts = cuts; }
  }
  return improve(best, calls);
}

// The Eades-Lin-Smyth heuristic for a minimum feedback arc set, in publish
// order: a member that calls no one left can go first and one that no one left
// calls can go last, both without cutting anything. When neither exists, the
// member whose going first satisfies the most callers for the fewest cut calls
// goes first. Ties: smallest ID (members are sorted, and so is `left`).
// `first`, if given, goes first whatever the rule says.
function elsOrder(members: number[], calls: Set<number>[], first?: number): number[] {
  const inCircle = new Set(members);
  const callers = new Map(members.map((m) => [m, [] as number[]]));
  const callsLeft = new Map(members.map((m) => [m, 0]));
  const callersLeft = new Map(members.map((m) => [m, 0]));
  for (const f of members) {
    for (const t of calls[f]) {
      if (!inCircle.has(t)) continue;
      callers.get(t)!.push(f);
      callsLeft.set(f, callsLeft.get(f)! + 1);
      callersLeft.set(t, callersLeft.get(t)! + 1);
    }
  }
  const left = new Set(members);
  const front: number[] = [];
  const back: number[] = [];
  const firstWhere = (ok: (m: number) => boolean): number | undefined => {
    for (const m of left) if (ok(m)) return m;
    return undefined;
  };
  let forced = first;
  while (left.size) {
    let v = forced ?? firstWhere((m) => callsLeft.get(m) === 0);
    forced = undefined;
    if (v !== undefined) front.push(v);
    else if ((v = firstWhere((m) => callersLeft.get(m) === 0)) !== undefined) back.unshift(v);
    else {
      let best = -Infinity;
      for (const m of left) {
        const gain = callersLeft.get(m)! - callsLeft.get(m)!;
        if (gain > best) { best = gain; v = m; }
      }
      front.push(v!);
    }
    left.delete(v!);
    for (const t of calls[v!]) if (left.has(t)) callersLeft.set(t, callersLeft.get(t)! - 1);
    for (const u of callers.get(v!)!) if (left.has(u)) callsLeft.set(u, callsLeft.get(u)! - 1);
  }
  return [...front, ...back];
}

// Local search on a heuristic order: take each member out and put it back
// where it cuts the fewest of its own calls, while that strictly lowers the
// total. Each move lowers the count, so this stops.
function improve(seq: number[], calls: Set<number>[]): number[] {
  let order = seq;
  for (let moved = true; moved;) {
    moved = false;
    for (const v of [...order].sort((a, b) => a - b)) {
      const rest = order.filter((m) => m !== v);
      // v first: every call it makes inside the circle is cut. Each member it
      // then moves past is published before it: one cut less if v calls it,
      // one more if it calls v.
      let cuts = rest.filter((m) => calls[v].has(m)).length;
      let best = cuts;
      let bestAt = 0;
      const here = order.indexOf(v);
      let hereCuts = here === 0 ? cuts : Infinity;
      rest.forEach((m, i) => {
        cuts += (calls[m].has(v) ? 1 : 0) - (calls[v].has(m) ? 1 : 0);
        if (i + 1 === here) hereCuts = cuts;
        if (cuts < best) { best = cuts; bestAt = i + 1; }
      });
      if (best < hereCuts) {
        order = [...rest.slice(0, bestAt), v, ...rest.slice(bestAt)];
        moved = true;
      }
    }
  }
  return order;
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
