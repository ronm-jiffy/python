/**
 * Pure functional deterministic PRNG (Mulberry32) so GameState remains 100% JSON-serializable.
 */
export function nextRandom(rngState: number): { value: number; nextState: number } {
  const nextState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(nextState ^ (nextState >>> 15), 1 | nextState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { value, nextState };
}

export function randomInt(rngState: number, minInclusive: number, maxInclusive: number): { value: number; nextState: number } {
  const { value, nextState } = nextRandom(rngState);
  const span = maxInclusive - minInclusive + 1;
  return {
    value: minInclusive + Math.floor(value * span),
    nextState,
  };
}

export function shuffleArray<T>(rngState: number, items: readonly T[]): { result: T[]; nextState: number } {
  const arr = [...items];
  let state = rngState;
  for (let i = arr.length - 1; i > 0; i--) {
    const r = randomInt(state, 0, i);
    state = r.nextState;
    const tmp = arr[i];
    arr[i] = arr[r.value];
    arr[r.value] = tmp;
  }
  return { result: arr, nextState: state };
}
