export function createOperationRateLimiter(): (operation: string, maximum: number) => boolean {
  const windows = new Map<string, { start: number; count: number }>();

  return (operation, maximum) => {
    const now = performance.now();
    const prior = windows.get(operation);
    const window = prior && now - prior.start < 60_000 ? prior : { start: now, count: 0 };
    windows.set(operation, window);
    return ++window.count <= maximum;
  };
}
