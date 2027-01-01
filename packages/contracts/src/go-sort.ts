/**
 * Go's `slices.SortFunc` (pattern-defeating quicksort, src/slices/zsortanyfunc.go, unchanged since
 * Go 1.21), ported line for line. It is not stable, but it is deterministic, and the ClickHouse
 * exporter sorts every attribute map with it (clickhouse-go `orderedmap.CollectN`): a map with a
 * repeated key holds the repeats in the order this sort leaves them, and the record hash sees that
 * order. A stable sort agrees up to 12 entries (insertion sort) and can differ above. Shared: the
 * ingest mapping (ch-rows.ts) and read-path's parity projection (parity-get.ts) both model the exporter.
 */
type Cmp<E> = (a: E, b: E) => number;

/** `bits.Len(uint(n))` for the lengths a slice has here. */
const bitsLen = (n: number): number => (n === 0 ? 0 : 32 - Math.clz32(n));

const MASK64 = (1n << 64n) - 1n;

function swap(data: unknown[], i: number, j: number): void {
  [data[i], data[j]] = [data[j], data[i]];
}

/** `cmp(data[i], data[j]) < 0`. */
function less<E>(data: E[], i: number, j: number, cmp: Cmp<E>): boolean {
  return cmp(data[i] as E, data[j] as E) < 0;
}

function insertionSort<E>(data: E[], a: number, b: number, cmp: Cmp<E>): void {
  for (let i = a + 1; i < b; i++) {
    for (let j = i; j > a && less(data, j, j - 1, cmp); j--) swap(data, j, j - 1);
  }
}

function siftDown<E>(data: E[], lo: number, hi: number, first: number, cmp: Cmp<E>): void {
  let root = lo;
  for (;;) {
    let child = 2 * root + 1;
    if (child >= hi) return;
    if (child + 1 < hi && less(data, first + child, first + child + 1, cmp)) child++;
    if (!less(data, first + root, first + child, cmp)) return;
    swap(data, first + root, first + child);
    root = child;
  }
}

function heapSort<E>(data: E[], a: number, b: number, cmp: Cmp<E>): void {
  const first = a;
  const hi = b - a;
  for (let i = Math.trunc((hi - 1) / 2); i >= 0; i--) siftDown(data, i, hi, first, cmp);
  for (let i = hi - 1; i >= 0; i--) {
    swap(data, first, first + i);
    siftDown(data, 0, i, first, cmp);
  }
}

const Hint = { Unknown: 0, Increasing: 1, Decreasing: 2 } as const;
type Hint = (typeof Hint)[keyof typeof Hint];

function pdqsort<E>(data: E[], a0: number, b0: number, limit0: number, cmp: Cmp<E>): void {
  const maxInsertion = 12;
  let a = a0;
  let b = b0;
  let limit = limit0;
  let wasBalanced = true;
  let wasPartitioned = true;
  for (;;) {
    const length = b - a;
    if (length <= maxInsertion) {
      insertionSort(data, a, b, cmp);
      return;
    }
    if (limit === 0) {
      heapSort(data, a, b, cmp);
      return;
    }
    if (!wasBalanced) {
      breakPatterns(data, a, b);
      limit--;
    }
    const chosen = choosePivot(data, a, b, cmp);
    let pivot = chosen[0];
    let hint: Hint = chosen[1];
    if (hint === Hint.Decreasing) {
      reverseRange(data, a, b);
      pivot = b - 1 - (pivot - a);
      hint = Hint.Increasing;
    }
    if (wasBalanced && wasPartitioned && hint === Hint.Increasing && partialInsertionSort(data, a, b, cmp)) return;
    if (a > 0 && !less(data, a - 1, pivot, cmp)) {
      a = partitionEqual(data, a, b, pivot, cmp);
      continue;
    }
    const [mid, alreadyPartitioned] = partition(data, a, b, pivot, cmp);
    wasPartitioned = alreadyPartitioned;
    const leftLen = mid - a;
    const rightLen = b - mid;
    const balanceThreshold = Math.trunc(length / 8);
    if (leftLen < rightLen) {
      wasBalanced = leftLen >= balanceThreshold;
      pdqsort(data, a, mid, limit, cmp);
      a = mid + 1;
    } else {
      wasBalanced = rightLen >= balanceThreshold;
      pdqsort(data, mid + 1, b, limit, cmp);
      b = mid;
    }
  }
}

function partition<E>(data: E[], a: number, b: number, pivot: number, cmp: Cmp<E>): [number, boolean] {
  swap(data, a, pivot);
  let i = a + 1;
  let j = b - 1;
  while (i <= j && less(data, i, a, cmp)) i++;
  while (i <= j && !less(data, j, a, cmp)) j--;
  if (i > j) {
    swap(data, j, a);
    return [j, true];
  }
  swap(data, i, j);
  i++;
  j--;
  for (;;) {
    while (i <= j && less(data, i, a, cmp)) i++;
    while (i <= j && !less(data, j, a, cmp)) j--;
    if (i > j) break;
    swap(data, i, j);
    i++;
    j--;
  }
  swap(data, j, a);
  return [j, false];
}

function partitionEqual<E>(data: E[], a: number, b: number, pivot: number, cmp: Cmp<E>): number {
  swap(data, a, pivot);
  let i = a + 1;
  let j = b - 1;
  for (;;) {
    while (i <= j && !less(data, a, i, cmp)) i++;
    while (i <= j && less(data, a, j, cmp)) j--;
    if (i > j) break;
    swap(data, i, j);
    i++;
    j--;
  }
  return i;
}

function partialInsertionSort<E>(data: E[], a: number, b: number, cmp: Cmp<E>): boolean {
  const maxSteps = 5;
  const shortestShifting = 50;
  let i = a + 1;
  for (let step = 0; step < maxSteps; step++) {
    while (i < b && !less(data, i, i - 1, cmp)) i++;
    if (i === b) return true;
    if (b - a < shortestShifting) return false;
    swap(data, i, i - 1);
    if (i - a >= 2) {
      for (let j = i - 1; j >= 1; j--) {
        if (!less(data, j, j - 1, cmp)) break;
        swap(data, j, j - 1);
      }
    }
    if (b - i >= 2) {
      for (let j = i + 1; j < b; j++) {
        if (!less(data, j, j - 1, cmp)) break;
        swap(data, j, j - 1);
      }
    }
  }
  return false;
}

function breakPatterns(data: unknown[], a: number, b: number): void {
  const length = b - a;
  if (length < 8) return;
  let random = BigInt(length);
  const modulus = BigInt(2 ** bitsLen(length));
  const next = (): bigint => {
    random ^= (random << 13n) & MASK64;
    random ^= random >> 7n;
    random ^= (random << 17n) & MASK64;
    return random;
  };
  const center = a + Math.trunc(length / 4) * 2;
  for (let idx = center - 1; idx <= center + 1; idx++) {
    let other = Number(next() & (modulus - 1n));
    if (other >= length) other -= length;
    swap(data, idx, a + other);
  }
}

function choosePivot<E>(data: E[], a: number, b: number, cmp: Cmp<E>): [number, Hint] {
  const shortestNinther = 50;
  const maxSwaps = 4 * 3;
  const l = b - a;
  const swaps = { n: 0 };
  let i = a + Math.trunc(l / 4);
  let j = a + Math.trunc(l / 4) * 2;
  let k = a + Math.trunc(l / 4) * 3;
  if (l >= 8) {
    if (l >= shortestNinther) {
      i = medianAdjacent(data, i, swaps, cmp);
      j = medianAdjacent(data, j, swaps, cmp);
      k = medianAdjacent(data, k, swaps, cmp);
    }
    j = median(data, i, j, k, swaps, cmp);
  }
  if (swaps.n === 0) return [j, Hint.Increasing];
  if (swaps.n === maxSwaps) return [j, Hint.Decreasing];
  return [j, Hint.Unknown];
}

function order2<E>(data: E[], a: number, b: number, swaps: { n: number }, cmp: Cmp<E>): [number, number] {
  if (less(data, b, a, cmp)) {
    swaps.n++;
    return [b, a];
  }
  return [a, b];
}

function median<E>(data: E[], a: number, b: number, c: number, swaps: { n: number }, cmp: Cmp<E>): number {
  const [a1, b1] = order2(data, a, b, swaps, cmp);
  const [b2] = order2(data, b1, c, swaps, cmp);
  const [, b3] = order2(data, a1, b2, swaps, cmp);
  return b3;
}

function medianAdjacent<E>(data: E[], a: number, swaps: { n: number }, cmp: Cmp<E>): number {
  return median(data, a - 1, a, a + 1, swaps, cmp);
}

function reverseRange(data: unknown[], a: number, b: number): void {
  for (let i = a, j = b - 1; i < j; i++, j--) swap(data, i, j);
}

/** `slices.SortFunc(x, cmp)`, in place. */
export function goSortFunc<E>(x: E[], cmp: Cmp<E>): E[] {
  pdqsort(x, 0, x.length, bitsLen(x.length), cmp);
  return x;
}
