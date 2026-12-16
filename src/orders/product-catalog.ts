/**
 * Server-side source of truth for product prices.
 *
 * Prices sent by the client are NEVER used. Update this catalog (or move it
 * to a database table later) whenever products/prices change.
 */
export interface CatalogProduct {
  gameAliases: string[];
  name: string;
  price: number;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const PRODUCT_CATALOG: CatalogProduct[] = [
  // Free Fire
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '25 Diamonds', price: 25 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '50 Diamonds', price: 45 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '115 Diamonds', price: 95 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '240 Diamonds', price: 190 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '355 Diamonds', price: 280 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '610 Diamonds', price: 480 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '1240 Diamonds', price: 950 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '2530 Diamonds', price: 1900 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: '5060 Diamonds', price: 3750 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: 'Weekly Diamond Pass', price: 155 },
  { gameAliases: ['free fire', 'freefire', 'ff'], name: 'Monthly Diamond Pass', price: 790 },

];

export function resolveProduct(
  gameId: string,
  gameName: string,
  packageName: string,
): CatalogProduct | undefined {
  const ids = [normalize(gameId), normalize(gameName)].filter(Boolean);
  const wantedPackage = normalize(packageName);

  return PRODUCT_CATALOG.find((product) => {
    const packageMatches = normalize(product.name) === wantedPackage;
    if (!packageMatches) return false;

    return product.gameAliases.some((alias) => {
      const normalizedAlias = normalize(alias);
      return ids.some(
        (id) =>
          id === normalizedAlias ||
          id.includes(normalizedAlias) ||
          normalizedAlias.includes(id),
      );
    });
  });
}
