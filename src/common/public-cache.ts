import { Header } from '@nestjs/common';

/**
 * Lets Vercel's CDN keep a public, non-personal answer for `seconds` and
 * serve a stale copy for a while longer while it refreshes in the
 * background. Browsers always revalidate (max-age=0), so admin changes
 * reach customers within `seconds`.
 */
export const PublicCache = (seconds = 30, staleSeconds = 300) =>
  Header(
    'Cache-Control',
    `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${staleSeconds}`,
  );
