import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { getSupabaseAdmin } from '../supabase/supabase-admin.js';

@Injectable()
export class BannersService {
  private readonly bucket = 'banners';

  private async uploadImage(file: Express.Multer.File): Promise<string> {
    if (!file) throw new BadRequestException('No image file provided');

    const ext = file.originalname.split('.').pop();
    const fileName = `${randomUUID()}.${ext}`;

    const { error: uploadError } = await getSupabaseAdmin()
      .storage.from(this.bucket)
      .upload(fileName, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (uploadError) throw new InternalServerErrorException(uploadError.message);

    const { data } = getSupabaseAdmin().storage.from(this.bucket).getPublicUrl(fileName);
    return data.publicUrl;
  }

  async create(file: Express.Multer.File) {
    const imageUrl = await this.uploadImage(file);

    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .insert({ image_url: imageUrl })
      .select()
      .single();

    if (error) throw new InternalServerErrorException(error.message);
    return data;
  }

  async getActiveBanners() {
    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (error) throw new InternalServerErrorException(error.message);
    return data;
  }

  async listAll() {
    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw new InternalServerErrorException(error.message);
    return data;
  }

  async deactivate(id: string) {
    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .update({ is_active: false })
      .eq('id', id)
      .select()
      .single();

    if (error) throw new InternalServerErrorException(error.message);
    if (!data) throw new NotFoundException('Banner not found');
    return data;
  }

  async delete(id: string) {
    const { data: banner, error: fetchError } = await getSupabaseAdmin()
      .from('banners')
      .select('image_url')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) throw new InternalServerErrorException(fetchError.message);
    if (!banner) throw new NotFoundException('Banner not found');

    const fileName = banner.image_url.split('/').pop();
    if (fileName) await getSupabaseAdmin().storage.from(this.bucket).remove([fileName]);

    const { error } = await getSupabaseAdmin().from('banners').delete().eq('id', id);
    if (error) throw new InternalServerErrorException(error.message);

    return { deleted: true };
  }
}