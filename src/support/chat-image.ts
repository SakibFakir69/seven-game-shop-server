import { BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';

/** Accepts plain JSON too. 4 MB keeps requests under Vercel's 4.5 MB limit. */
export const ChatImageInterceptor = FileInterceptor('image', {
  storage: memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
      callback(null, true);
    } else {
      callback(
        new BadRequestException('Only jpeg, png, webp or gif allowed'),
        false,
      );
    }
  },
});
