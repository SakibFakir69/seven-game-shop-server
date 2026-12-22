import { dbError } from '../common/db-error.js';
import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getSupabaseAdmin } from './supabase-admin.util.js';

export function detectImageExtension(file: Express.Multer.File): string {
  const b = file.buffer;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'jpg';
  }
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    b.length >= 6 &&
    (b.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      b.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'gif';
  }
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString('ascii') === 'RIFF' &&
    b.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  throw new BadRequestException('File content is not a valid image');
}

export function publicBucket(): string {
  return process.env.SUPABASE_PUBLIC_BUCKET || 'sevengamesshoptopup';
}

/** Validates image bytes, uploads to Supabase Storage and returns the public URL. */
export async function uploadPublicImage(
  file: Express.Multer.File | undefined,
  prefix: string,
): Promise<string> {
  if (!file) throw new BadRequestException('No image file provided');

  const ext = detectImageExtension(file);
  const fileName = `${prefix}/${randomUUID()}.${ext}`;
  const bucket = publicBucket();

  const { error } = await getSupabaseAdmin()
    .storage.from(bucket)
    .upload(fileName, file.buffer, {
      // The type found in the bytes, not the one the client claimed.
      contentType: ext === 'jpg' ? 'image/jpeg' : `image/${ext}`,
      upsert: false,
    });

  if (error) throw dbError(error);

  const { data } = getSupabaseAdmin()
    .storage.from(bucket)
    .getPublicUrl(fileName);

  return data.publicUrl;
}
