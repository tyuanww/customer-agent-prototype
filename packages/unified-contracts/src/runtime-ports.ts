export const RUNTIME_PORT_PAIRS = Object.freeze({
  macSynthetic: Object.freeze({ api: 43100, identity: 43101 }),
  macBusiness: Object.freeze({ api: 43210, identity: 43211 }),
  production: Object.freeze({ api: 43115, identity: 43116 }),
  wslTest: Object.freeze({ api: 43180, identity: 43181 }),
});

const { macBusiness, production, wslTest } = RUNTIME_PORT_PAIRS;

export function isMacBusinessPort(port: number): boolean {
  return port === macBusiness.api || port === macBusiness.identity;
}

export function isServicePort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65_535 && !isMacBusinessPort(port);
}

function isProductionPort(port: number): boolean {
  return port === production.api || port === production.identity;
}

export function isReservedSyntheticPort(port: number): boolean {
  return isMacBusinessPort(port) || isProductionPort(port) || port === wslTest.api || port === wslTest.identity;
}

export function loopbackService(value: unknown): Readonly<{ origin: string; port: number }> | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  const port = Number(url.port);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !isServicePort(port)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return undefined;
  }
  return { origin: url.origin, port };
}

export function syntheticLoopbackService(value: unknown): ReturnType<typeof loopbackService> {
  const service = loopbackService(value);
  return service && !isProductionPort(service.port) ? service : undefined;
}

export function syntheticDesktopOrigins(apiOrigin: unknown, identityOrigin: unknown):
  Readonly<{ apiOrigin: string; identityOrigin: string }> | undefined {
  const api = syntheticLoopbackService(apiOrigin);
  const identity = syntheticLoopbackService(identityOrigin);
  if (!api || !identity || identity.port !== api.port + 1) return undefined;
  return { apiOrigin: api.origin, identityOrigin: identity.origin };
}
