import {
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

export interface SettingsInput {
  siteName?: string;
  supportEmail?: string | null;
  supportPhone?: string | null;
  currency?: string;
  timezone?: string;
  orderPrefix?: string;
  maintenanceMode?: boolean;
  maintenanceMessage?: string | null;
  emailNotifications?: boolean;
  pushNotifications?: boolean;
  announcement?: string | null;
}

const DEFAULTS = {
  id: 1,
  site_name: 'Seven Game Shop',
  support_email: null as string | null,
  support_phone: null as string | null,
  currency: 'BDT',
  timezone: 'Asia/Dhaka',
  order_prefix: 'SGS',
  maintenance_mode: false,
  maintenance_message: null as string | null,
  email_notifications: true,
  push_notifications: true,
  announcement: null as string | null,
  updated_by: null as string | null,
  created_at: null as string | null,
  updated_at: null as string | null,
};

export interface StoreStatus {
  maintenance: boolean;
  message: string | null;
}

export const DEFAULT_MAINTENANCE_MESSAGE =
  'We are doing some maintenance and new orders are paused. Please check back soon.';

/** How long a server instance reuses the maintenance flag it read. */
const STATUS_TTL_MS = 10_000;

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);
  private status: { value: StoreStatus; at: number } | null = null;

  constructor(private readonly supabase: SupabaseService) {}

  /**
   * Whether the shop is in maintenance, for the storefront and checkout.
   * If the settings cannot be read the shop stays open: a database hiccup
   * should not stop sales.
   */
  async storeStatus(): Promise<StoreStatus> {
    if (this.status && Date.now() - this.status.at < STATUS_TTL_MS) {
      return this.status.value;
    }
    const { data, error } = await this.supabase.client
      .from('admin_settings')
      .select('maintenance_mode, maintenance_message')
      .eq('id', 1)
      .maybeSingle();
    if (error) {
      this.logger.warn(`Maintenance flag not read: ${error.message}`);
      return this.status?.value ?? { maintenance: false, message: null };
    }
    const maintenance = Boolean(data?.maintenance_mode);
    const value: StoreStatus = {
      maintenance,
      message: maintenance
        ? (data?.maintenance_message?.trim() || DEFAULT_MAINTENANCE_MESSAGE)
        : null,
    };
    this.status = { value, at: Date.now() };
    return value;
  }

  /** Stops new orders while the shop is in maintenance. */
  async assertStoreOpen(): Promise<void> {
    const status = await this.storeStatus();
    if (status.maintenance) {
      throw new ServiceUnavailableException(status.message ?? DEFAULT_MAINTENANCE_MESSAGE);
    }
  }

  async get() {
    const { data, error } = await this.supabase.client
      .from('admin_settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle();
    if (error) throw new InternalServerErrorException('Unable to load settings');
    return data ?? DEFAULTS;
  }

  async update(dto: SettingsInput, actorId: string) {
    const updates: Record<string, unknown> = {};
    if (dto.siteName !== undefined) updates.site_name = dto.siteName.trim();
    if (dto.supportEmail !== undefined) updates.support_email = dto.supportEmail?.trim() || null;
    if (dto.supportPhone !== undefined) updates.support_phone = dto.supportPhone?.trim() || null;
    if (dto.currency !== undefined) updates.currency = dto.currency.trim().toUpperCase();
    if (dto.timezone !== undefined) updates.timezone = dto.timezone.trim();
    if (dto.orderPrefix !== undefined) updates.order_prefix = dto.orderPrefix.trim().toUpperCase();
    if (dto.maintenanceMode !== undefined) updates.maintenance_mode = dto.maintenanceMode;
    if (dto.maintenanceMessage !== undefined) {
      updates.maintenance_message = dto.maintenanceMessage?.trim() || null;
    }
    if (dto.emailNotifications !== undefined) updates.email_notifications = dto.emailNotifications;
    if (dto.pushNotifications !== undefined) updates.push_notifications = dto.pushNotifications;
    if (dto.announcement !== undefined) updates.announcement = dto.announcement?.trim() || null;

    this.status = null;
    updates.updated_by = actorId;
    updates.updated_at = new Date().toISOString();

    const { data: existing, error: fetchError } = await this.supabase.client
      .from('admin_settings')
      .select('id')
      .eq('id', 1)
      .maybeSingle();
    if (fetchError) throw new InternalServerErrorException('Unable to load settings');

    if (!existing) {
      const { data, error } = await this.supabase.client
        .from('admin_settings')
        .insert({ id: 1, ...updates })
        .select()
        .single();
      if (error) throw new InternalServerErrorException('Unable to save settings');
      return data;
    }

    const { data, error } = await this.supabase.client
      .from('admin_settings')
      .update(updates)
      .eq('id', 1)
      .select()
      .single();
    if (error) throw new InternalServerErrorException('Unable to save settings');
    return data;
  }
}
