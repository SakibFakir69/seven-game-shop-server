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
  return typeof value === 'string' ? value.replace(/[/_.|:-]+/g, ' ').trim() : '';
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

/** "Indonesia ", "indonesia" and "INDONESIA" are the same region. */
export function normalizeRegion(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    : '';
}

/**
 * The supplier region of a package: its stored group label, or the region
 * part of the key ("topup/<game>/<region>/<product>").
 */
export function packageRegion(pkg: {
  region?: unknown;
  supplier_product_key?: unknown;
  package_identifier?: unknown;
}): string {
  const label = normalizeRegion(pkg.region);
  if (label) return label;
  const parts = String(pkg.supplier_product_key ?? pkg.package_identifier ?? '').split('/');
  return parts.length >= 3 ? normalizeRegion(parts[parts.length - 2]) : '';
}

/** Extra regions an admin switched on for one game. */
/**
 * An admin's region switches for one game.
 * - extra: other countries' regions switched on (off by default).
 * - disabled: regions switched off that are on by default (Bangladesh,
 *   global or unlabelled ones).
 * Values are normalized region ids, as packageRegion() returns them.
 */
export interface RegionRules {
  extra: string[];
  disabled: string[];
}

export const NO_REGION_RULES: RegionRules = Object.freeze({ extra: [], disabled: [] }) as RegionRules;

function regionList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(normalizeRegion).filter(Boolean))] : [];
}

export function extraRegionsOf(game: { extra_regions?: unknown } | null | undefined): string[] {
  return regionList(game?.extra_regions);
}

export function regionRulesOf(
  game: { extra_regions?: unknown; disabled_regions?: unknown } | null | undefined,
): RegionRules {
  return { extra: regionList(game?.extra_regions), disabled: regionList(game?.disabled_regions) };
}

/** Accepts rules, or a plain list of extra regions (older callers). */
export function toRegionRules(rules: RegionRules | string[] | null | undefined): RegionRules {
  if (!rules) return NO_REGION_RULES;
  if (Array.isArray(rules)) return { extra: rules, disabled: [] };
  return rules;
}

/** Whether a region is on by default: Bangladesh, global or unlabelled. */
export function isDefaultRegion(labels: unknown[]): boolean {
  return regionVerdict(labels) !== 'foreign';
}

/**
 * Package-level check. Bangladesh and global packages are sold unless an
 * admin switched their region off for this game; another country's region
 * is sold only when an admin switched it on.
 *
 * The group label is checked first: a "Global" group keeps its products
 * even if a product name mentions a country by accident. Only the region
 * part of the key is used, never the game slug or product name in it.
 */
export function isSellablePackage(
  pkg: {
    region?: unknown;
    name?: unknown;
    supplier_product_key?: unknown;
    package_identifier?: unknown;
  },
  rulesInput: RegionRules | string[] = NO_REGION_RULES,
): boolean {
  const rules = toRegionRules(rulesInput);
  if (rules.extra.length > 0 || rules.disabled.length > 0) {
    const region = packageRegion(pkg);
    if (region && rules.disabled.includes(region)) return false;
    if (region && rules.extra.includes(region)) return true;
  }

  const group = regionVerdict([pkg.region]);
  if (group === 'bd' || group === 'global') return true;
  if (group === 'foreign') return false;

  const key = String(pkg.supplier_product_key ?? pkg.package_identifier ?? '');
  const parts = key.split('/');
  const keyRegion = regionVerdict([parts.length >= 3 ? parts[parts.length - 2] : '']);
  if (keyRegion === 'bd' || keyRegion === 'global') return true;
  if (keyRegion === 'foreign') return false;

  // Last: the product name, using full country names only.
  return regionVerdict([pkg.name], 'name') !== 'foreign';
}

/**
 * Loads each game's region switches. Tolerates a database without the
 * columns yet (migrations not run): games then follow the default rule.
 */
export async function loadRegionRules(
  client: any,
  gameIds: string[],
): Promise<Map<string, RegionRules>> {
  const result = new Map<string, RegionRules>();
  const ids = [...new Set(gameIds.filter(Boolean))];
  if (ids.length === 0) return result;
  try {
    let { data, error } = await client
      .from('games')
      .select('id, extra_regions, disabled_regions')
      .in('id', ids);
    if (error) {
      // Only the older column exists.
      ({ data, error } = await client.from('games').select('id, extra_regions').in('id', ids));
    }
    if (error || !Array.isArray(data)) return result;
    for (const row of data) result.set(row.id, regionRulesOf(row));
  } catch {
    // Region switches are optional: never let them break a sale or a listing.
  }
  return result;
}

/** @deprecated use loadRegionRules */
export const loadExtraRegions = loadRegionRules;
