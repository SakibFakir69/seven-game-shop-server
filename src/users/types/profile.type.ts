export interface UserProfile {
  id: string;
  google_id?: string;
  email: string;
  name: string | null;
  avatar_url: string | null;
  role: string;
  status: string;
  is_deleted: boolean;
  terms_accepted: boolean;
  terms_accepted_at: string | null;
  created_at: string;
  updated_at: string;
}
