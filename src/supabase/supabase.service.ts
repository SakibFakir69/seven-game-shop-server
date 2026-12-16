import { Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from './supabase-admin.util.js';

/**
 * Thin DI wrapper around getSupabaseAdmin(). Keeps the lazy-init singleton
 * (safe no matter when ConfigModule finishes loading .env) while still letting
 * every service/controller just inject `SupabaseService` instead of importing
 * the util directly everywhere.
 */
@Injectable()
export class SupabaseService {
  get client(): SupabaseClient {
    return getSupabaseAdmin();
  }
}