// Throwaway (#674): one new violation; `nx lint web` must fail on it.
export function bang(m: Map<string, number>): number {
  return m.get('a')!;
}
