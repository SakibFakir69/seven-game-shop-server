import { describe, expect, it } from 'vitest';

import { ownAvatarPath } from './users.service.js';

const base = 'https://x.supabase.co/storage/v1/object/public/sevengamesshoptopup/';

describe('ownAvatarPath', () => {
  it('finds a photo the same user uploaded', () => {
    expect(ownAvatarPath(`${base}avatars/u1/a.webp`, 'u1')).toBe('avatars/u1/a.webp');
  });

  it('never points at someone else’s file, a game image or a Google photo', () => {
    expect(ownAvatarPath(`${base}avatars/u2/a.webp`, 'u1')).toBeNull();
    expect(ownAvatarPath(`${base}games/g.png`, 'u1')).toBeNull();
    expect(ownAvatarPath(`${base}avatars/u1/../u2/a.webp`, 'u1')).toBeNull();
    expect(ownAvatarPath('https://lh3.googleusercontent.com/a/photo', 'u1')).toBeNull();
    expect(ownAvatarPath(null, 'u1')).toBeNull();
  });
});
