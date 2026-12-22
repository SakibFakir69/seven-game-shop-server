import { PlayerLookupService } from './player-lookup.service.js';

const FREE_FIRE = { slug: 'ff', supplier_game_slug: 'free-fire' };
const MLBB = { slug: 'mlbb', supplier_game_slug: null };

function mockFetch(...replies: Array<{ status?: number; body: unknown } | Error>) {
  const fetchMock = vi.fn(async (_url: string, _init?: any) => {
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('PlayerLookupService Free Fire', () => {
  it('returns the real nickname', async () => {
    const fetchMock = mockFetch({ body: { status: 'EXISTS', region: null, nickname: 'Pro Gamer' } });

    await expect(new PlayerLookupService().lookup(FREE_FIRE, '123456789')).resolves.toEqual({
      status: 'found', username: 'Pro Gamer', region: null,
    });
    expect(fetchMock.mock.calls[0][0]).toContain('/v1/region-check?game=free-fire&uid=123456789');
  });

  it('reports an ID that does not exist', async () => {
    mockFetch({ body: { status: 'UID_NOT_FOUND', region: null, nickname: null } });
    await expect(new PlayerLookupService().lookup(FREE_FIRE, '123456789')).resolves.toMatchObject({ status: 'not_found' });
  });

  it.each([
    ['is down', new Error('network')],
    ['is rate limited', { status: 429, body: { error: { code: 'rate_limited' } } }],
    ['cannot decide', { body: { status: 'UNVERIFIED', region: null, nickname: null } }],
  ])('never calls an ID wrong when the service %s', async (_name, reply) => {
    mockFetch(reply);
    await expect(new PlayerLookupService().lookup(FREE_FIRE, '123456789')).resolves.toMatchObject({
      status: 'unavailable', username: null,
    });
  });

  it('caches a found player but not an outage', async () => {
    const fetchMock = mockFetch(new Error('network'), { body: { status: 'OK', region: 'BD', nickname: 'A' } });
    const service = new PlayerLookupService();
    await service.lookup(FREE_FIRE, '123456789');
    await service.lookup(FREE_FIRE, '123456789');
    await service.lookup(FREE_FIRE, '123456789');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('PlayerLookupService other games', () => {
  it('is unavailable without a provider key and makes no request', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    const fetchMock = mockFetch({ body: {} });
    const pubg = { slug: 'pubg-mobile', supplier_game_slug: null };
    await expect(new PlayerLookupService().lookup(pubg, '5211580693')).resolves.toMatchObject({ status: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('looks up Mobile Legends for free through Codashop', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    const fetchMock = mockFetch({
      body: { success: true, errorCode: '', confirmationFields: { username: 'Kenshin%2B07', country: 'ID' } },
    });
    await expect(new PlayerLookupService().lookup(MLBB, '1393323764', '15748')).resolves.toEqual({
      status: 'found', username: 'Kenshin+07', region: 'ID',
    });
    expect(fetchMock.mock.calls[0][0]).toContain('codashop.com/initPayment.action');
    const sent = new URLSearchParams(fetchMock.mock.calls[0][1].body);
    expect(sent.get('user.userId')).toBe('1393323764');
    expect(sent.get('user.zoneId')).toBe('15748');
    expect(sent.get('voucherTypeName')).toBe('MOBILE_LEGENDS');
  });

  it('reports a Mobile Legends ID Codashop says is wrong', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    mockFetch({ body: { success: false, errorCode: '-100', errorMsg: 'Invalid user ID' } });
    await expect(new PlayerLookupService().lookup(MLBB, '1', '1')).resolves.toMatchObject({ status: 'not_found' });
  });

  it('falls back to the community API when Codashop is down', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    const fetchMock = mockFetch(
      { status: 503, body: { message: 'blocked' } },
      { body: { success: true, name: 'kenshin07', country: 'Indonesia' } },
    );
    await expect(new PlayerLookupService().lookup(MLBB, '1393323764', '15748')).resolves.toEqual({
      status: 'found', username: 'kenshin07', region: 'Indonesia',
    });
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/nickname\/ml\?id=1393323764&server=15748$/);
  });

  it('does not call a Mobile Legends ID wrong when the free service crashes', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('error code: 1101', { status: 500 })));
    await expect(new PlayerLookupService().lookup(MLBB, '1', '1')).resolves.toMatchObject({ status: 'unavailable' });
  });

  it.each([
    ['genshin-impact', '/api/uid/618285856?info', { playerInfo: { nickname: 'Traveler' } }],
    ['honkai-star-rail', '/api/hsr/uid/618285856?info', { detailInfo: { nickname: 'Traveler' } }],
    ['zenless-zone-zero', '/api/zzz/uid/618285856?info', {
      PlayerInfo: { SocialDetail: { ProfileDetail: { Nickname: 'Traveler' } } },
    }],
  ])('looks up %s for free', async (slug, path, body) => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    const fetchMock = mockFetch({ body });
    await expect(new PlayerLookupService().lookup({ slug }, '618285856')).resolves.toMatchObject({
      status: 'found', username: 'Traveler',
    });
    expect(fetchMock.mock.calls[0][0]).toBe(`https://enka.network${path}`);
    expect(fetchMock.mock.calls[0][1].headers['User-Agent']).toBeTruthy();
  });

  it.each([
    [404, 'not_found', 'not_found'],
    [400, 'wrong_uid', 'not_found'],
    [404, 'profile_unavailable', 'unavailable'],
    [424, 'maintenance', 'unavailable'],
    [429, 'upstream_busy', 'unavailable'],
  ])('maps a Genshin %i %s to %s', async (status, code, expected) => {
    vi.stubEnv('NEFERBYTE_API_KEY', '');
    mockFetch({ status, body: { message: 'x', code } });
    await expect(new PlayerLookupService().lookup({ slug: 'genshin-impact' }, '899999999')).resolves.toMatchObject({ status: expected });
  });

  it('looks up Mobile Legends by ID and server', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', 'test-key');
    const fetchMock = mockFetch({ body: { success: true, data: { username: 'NeferKing' } } });
    await expect(new PlayerLookupService().lookup(MLBB, '1393323764', '15748')).resolves.toMatchObject({
      status: 'found', username: 'NeferKing',
    });
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/game-id-checker\/mobile-legends\/1393323764\/15748$/);
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('test-key');
  });

  it('is unavailable for Mobile Legends without a server ID', async () => {
    vi.stubEnv('NEFERBYTE_API_KEY', 'test-key');
    const fetchMock = mockFetch({ body: {} });
    await expect(new PlayerLookupService().lookup(MLBB, '1393323764')).resolves.toMatchObject({ status: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["Can't find a username for \"User ID: 1\".", 'not_found'],
    ['You have reached your daily limit today.', 'unavailable'],
  ])('maps "%s" to %s', async (msg, status) => {
    vi.stubEnv('NEFERBYTE_API_KEY', 'test-key');
    mockFetch({ body: { error: true, msg } });
    const service = new PlayerLookupService();
    service.retryDelayMs = 0;
    await expect(service.lookup(MLBB, '1', '2')).resolves.toMatchObject({ status });
  });
});

describe('PlayerLookupService Roblox (official Users API)', () => {
  const ROBLOX = { slug: 'roblox', supplier_game_slug: null };

  it('finds a user by ID', async () => {
    const fetchMock = mockFetch({ body: { id: 1, name: 'Roblox', displayName: 'Roblox' } });
    await expect(new PlayerLookupService().lookup(ROBLOX, '1')).resolves.toMatchObject({ status: 'found', username: 'Roblox' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://users.roblox.com/v1/users/1');
  });

  it('finds a user by username and shows the display name', async () => {
    const fetchMock = mockFetch({ body: { data: [{ id: 5, name: 'builder_bob', displayName: 'Bob' }] } });
    await expect(new PlayerLookupService().lookup(ROBLOX, 'builder_bob')).resolves.toMatchObject({
      status: 'found', username: 'Bob (@builder_bob)',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ usernames: ['builder_bob'], excludeBannedUsers: true });
  });

  it('reports a username or ID that does not exist', async () => {
    mockFetch({ body: { data: [] } });
    await expect(new PlayerLookupService().lookup(ROBLOX, 'nobody_here_x')).resolves.toMatchObject({ status: 'not_found' });
    mockFetch({ status: 404, body: { errors: [{ code: 3, message: 'The user id is invalid.' }] } });
    await expect(new PlayerLookupService().lookup(ROBLOX, '999999999999')).resolves.toMatchObject({ status: 'not_found' });
  });
});
