import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { detectImageExtension } from '../common/image-type.js';
import { getSupabaseAdmin } from '../supabase/supabase-admin.util.js';

export interface BannerMetadataInput {
  title?: string | null;
  subtitle?: string | null;
  linkUrl?: string | null;
  displayOrder?: number;
  isActive?: boolean;
}

@Injectable()
export class BannersService {
  private get bucket(): string {
    return process.env.SUPABASE_BANNERS_BUCKET || 'sevengamesshoptopup';
  }

  private async uploadImage(file: Express.Multer.File): Promise<string> {
    if (!file) throw new BadRequestException('No image file provided');

    // Validate actual file bytes, not just the client-supplied mimetype/name.
    const ext = detectImageExtension(file.buffer);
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

  async create(file: Express.Multer.File, metadata: BannerMetadataInput = {}) {
    const imageUrl = await this.uploadImage(file);

    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .insert({
        image_url: imageUrl,
        title: metadata.title?.trim() || null,
        subtitle: metadata.subtitle?.trim() || null,
        link_url: metadata.linkUrl?.trim() || null,
      })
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
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) throw new InternalServerErrorException(error.message);
    return data;
  }

  async listAll() {
    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .select('*')
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false });

    if (error) throw new InternalServerErrorException(error.message);
    return data;
  }

  async update(id: string, metadata: BannerMetadataInput) {
    const updates: Record<string, unknown> = {};
    if (metadata.title !== undefined) updates.title = metadata.title?.trim() || null;
    if (metadata.subtitle !== undefined) updates.subtitle = metadata.subtitle?.trim() || null;
    if (metadata.linkUrl !== undefined) updates.link_url = metadata.linkUrl?.trim() || null;
    if (metadata.displayOrder !== undefined) updates.display_order = metadata.displayOrder;
    if (metadata.isActive !== undefined) updates.is_active = metadata.isActive;

    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();

    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) throw new InternalServerErrorException(error.message);
    if (!data) throw new NotFoundException('Banner not found');
    return data;
  }

  async activate(id: string) {
    return this.setActive(id, true);
  }

  async deactivate(id: string) {
    return this.setActive(id, false);
  }

  private async setActive(id: string, isActive: boolean) {
    const { data, error } = await getSupabaseAdmin()
      .from('banners')
      .update({ is_active: isActive, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();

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

    let fileName: string | undefined;
    try {
      fileName = new URL(banner.image_url).pathname.split('/').pop();
    } catch {
      fileName = undefined;
    }
    if (fileName && /^[A-Za-z0-9._-]+$/.test(fileName)) {
      await getSupabaseAdmin().storage.from(this.bucket).remove([fileName]);
    }

    const { error } = await getSupabaseAdmin().from('banners').delete().eq('id', id);
    if (error) throw new InternalServerErrorException(error.message);

    return { deleted: true };
  }
}
