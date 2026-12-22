/**
 * The shop sells only Bangladesh-server packages and global top-ups.
 *
 * RechargeGames marks the region in different places: the group a product
 * sits in, the product key ("mlbb/indonesia/86-diamonds") or the product
 * name ("86 Diamonds (Malaysia)"). All of them are checked.
 */

const BD = /(^|[^a-z])(bd|bgd|bangladesh|bangla|dhaka)([^a-z]|$)/i;
const GLOBAL = /(^|[^a-z])(global|international|intl|worldwide|world|all[ -]?regions?|any[ -]?region)([^a-z]|$)/i;

/** Country and region names that mean a package is for another market. */
const FOREIGN_NAMES = [
  'indonesia', 'indo', 'malaysia', 'singapore', 'philippines?', 'phillipines?', 'pilipinas',
  'thailand', 'thai', 'vietnam', 'viet ?nam', 'myanmar', 'burma', 'cambodia', 'laos',
  'brunei', 'india', 'pakistan', 'nepal', 'sri ?lanka', 'china', 'hong ?kong', 'taiwan',
  'japan', 'korea', 'russia', 'turkey', 'turkiye', 'brazil', 'brasil', 'mexico', 'latam',
  'latin ?america', 'europe', 'north ?america', 'middle ?east', 'mena', 'saudi', 'uae',
  'egypt', 'africa', 'nigeria', 'australia', 'oceania', 'canada', 'germany', 'france',
  'spain', 'italy', 'southeast ?asia', 'sea server', 'asia server',
];

/**
 * Two-letter country codes. Only trusted in group labels and product keys:
 * in a product name "in", "my" or "us" are ordinary words.
 */
const FOREIGN_CODES = [
  'id', 'my', 'sg', 'ph', 'th', 'vn', 'mm', 'kh', 'in', 'pk', 'np', 'lk', 'cn', 'hk',
  'tw', 'jp', 'kr', 'ru', 'tr', 'br', 'mx', 'sa', 'ae', 'au', 'us', 'uk', 'eu', 'na',
  'sea', 'asia', 'cis', 'latam', 'mena', 'ksa',
];

const wordsRegex = (list: string[]) =>
  new RegExp(`(^|[^a-z])(${list.join('|')})([^a-z]|$)`, 'i');
const FOREIGN_NAME = wordsRegex(FOREIGN_NAMES);
const FOREIGN_LABEL = wordsRegex([...FOREIGN_NAMES, ...FOREIGN_CODES]);

export type RegionVerdict = 'bd' | 'global' | 'foreign' | 'unknown';

/** Splits keys like "mlbb/indonesia/86-diamonds" into searchable words. */
function words(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\/_.|:-]+/g, ' ').trim() : '';
}

/**
 * Bangladesh or global wins over everything else; any other country means
 * foreign. Text that names no market at all is `unknown`.
 */
export function regionVerdict(
  labels: unknown[],
  kind: 'label' | 'name' = 'label',
): RegionVerdict {
  const text = labels.map(words).filter(Boolean).join(' | ');
  if (!text) return 'unknown';
  if (BD.test(text)) return 'bd';
  if (GLOBAL.test(text)) return 'global';
  const foreign = kind === 'label' ? FOREIGN_LABEL : FOREIGN_NAME;
  if (foreign.test(text)) return 'foreign';
  return 'unknown';
}

/**
 * Package-level check. The group label is checked first: a "Global" group
 * keeps its products even if a product name mentions a country by accident.
 * Only the region-bearing middle part of the key is used, because the first
 * part is the game slug and the last part is the product itself.
 */
export function isSellablePackage(pkg: {
  region?: unknown;
  name?: unknown;
  supplier_product_key?: unknown;
  package_identifier?: unknown;
}): boolean {
  const group = regionVerdict([pkg.region]);
  if (group === 'bd' || group === 'global') return true;
  if (group === 'foreign') return false;

  const key = String(pkg.supplier_product_key ?? pkg.package_identifier ?? '');
  const keyRegion = regionVerdict([key.split('/').slice(1, -1).join(' ')]);
  if (keyRegion === 'bd' || keyRegion === 'global') return true;
  if (keyRegion === 'foreign') return false;

  // Last: the product name, using full country names only.
  return regionVerdict([pkg.name], 'name') !== 'foreign';
}
