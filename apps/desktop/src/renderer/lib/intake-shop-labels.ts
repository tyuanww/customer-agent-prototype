import type { IntakeQueryContext } from '@shared/content-intake-query';

export function describeShops({ shops, shopNames, shopNamesValidUntil }: Pick<IntakeQueryContext, 'shops' | 'shopNames' | 'shopNamesValidUntil'>) {
  const names = new Map(shopNamesValidUntil && Date.parse(shopNamesValidUntil) > Date.now()
    ? shopNames.map(name => [name.id, name.label]) : []);
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  const shopLabels = new Map<string, string>();
  for (const id of shops) {
    const name = names.get(id);
    shopLabels.set(id, !name ? id : (counts.get(name) ?? 0) > 1 ? `${name}（${id}）` : name);
  }
  return { shopLabels, usingShopIds: shops.some(id => !names.get(id)) };
}
