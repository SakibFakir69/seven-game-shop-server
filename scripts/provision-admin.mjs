#!/usr/bin/env node
/**
 * Provision (create or promote) an admin / super admin account for the
 * Seven Game Shop admin console.
 *
 * Usage:
 *   node scripts/provision-admin.mjs --email admin@example.com --password "Secret123!" --name "Admin" --role super_admin
 *
 * All flags can also be provided via environment variables:
 *   ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME, ADMIN_ROLE
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment or
 * in the server `.env` file. Never commit real credentials.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient } from '@supabase/supabase-js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(__dirname, '..');

function loadEnvFile() {
  try {
    const raw = readFileSync(resolve(serverRoot, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index === -1) continue;
      const key = trimmed.slice(0, index).trim();
      let value = trimmed.slice(index + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional when variables are provided by the shell.
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (!part.startsWith('--')) continue;
    const key = part.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

loadEnvFile();
const args = parseArgs(process.argv.slice(2));

const email = String(args.email || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const password = String(args.password || process.env.ADMIN_PASSWORD || '');
const name = String(args.name || process.env.ADMIN_NAME || 'Super Admin').trim();
const role = String(args.role || process.env.ADMIN_ROLE || 'super_admin').trim();

if (!email || !password) {
  console.error('Missing --email or --password (or ADMIN_EMAIL / ADMIN_PASSWORD).');
  process.exit(1);
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Invalid email address.');
  process.exit(1);
}
if (password.length < 8) {
  console.error('Password must be at least 8 characters.');
  process.exit(1);
}
if (!['admin', 'super_admin'].includes(role)) {
  console.error('--role must be "admin" or "super_admin".');
  process.exit(1);
}

const url = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
if (!url || !serviceRoleKey) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.');
  process.exit(1);
}

const supabase = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

async function findAuthUserByEmail(targetEmail) {
  let page = 1;
  for (;;) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const match = (data.users ?? []).find(
      (user) => (user.email ?? '').toLowerCase() === targetEmail,
    );
    if (match) return match;
    if (!data.users || data.users.length < 200) return null;
    page += 1;
    if (page > 50) return null;
  }
}

async function main() {
  let authUser = await findAuthUserByEmail(email);

  if (authUser) {
    const { data, error } = await supabase.auth.admin.updateUserById(authUser.id, {
      password,
      email_confirm: true,
      user_metadata: { full_name: name },
    });
    if (error) throw error;
    authUser = data.user;
    console.log(`Updated existing Supabase Auth user: ${email}`);
  } else {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: name },
    });
    if (error) throw error;
    authUser = data.user;
    console.log(`Created Supabase Auth user: ${email}`);
  }

  const now = new Date().toISOString();
  const { data: existing, error: existingError } = await supabase
    .from('users')
    .select('id')
    .eq('id', authUser.id)
    .maybeSingle();
  if (existingError) throw existingError;

  const profile = {
    id: authUser.id,
    google_id: authUser.id,
    email,
    name,
    avatar_url: null,
    role,
    status: 'active',
    is_deleted: false,
    terms_accepted: true,
    terms_accepted_at: now,
    updated_at: now,
  };

  if (existing) {
    const { error } = await supabase.from('users').update(profile).eq('id', authUser.id);
    if (error) throw error;
    console.log(`Promoted existing profile to ${role}: ${email}`);
  } else {
    const { error } = await supabase.from('users').insert(profile);
    if (error) throw error;
    console.log(`Created profile with role ${role}: ${email}`);
  }

  console.log(`Done. Sign in at the admin app with ${email} (${role}).`);
}

main().catch((error) => {
  console.error('Provisioning failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
