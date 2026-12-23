import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  detectImageExtension,
  IMAGE_CONTENT_TYPES,
} from '../common/image-type.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

type Role = 'customer' | 'admin';

interface MessageInput {
  body?: string;
  orderId?: string;
}

interface Position {
  before?: string;
  after?: string;
}

const PAGE_SIZE = 30;
const POLL_LIMIT = 100;
const MAX_MESSAGES_PER_MINUTE = 20;
/** Photos a customer may send a day; keeps Supabase Free storage from filling. */
const MAX_IMAGES_PER_DAY = 15;
const IMAGE_BUCKET = 'chat-images';
const IMAGE_LINK_SECONDS = 60 * 60;

const COLUMNS =
  'id, user_id, sender_id, sender_role, body, image_path, seen_at, created_at, orders(id, order_number, status, product_name, amount)';

/**
 * Support chat, one conversation per customer like a messenger. There is
 * nothing to open or close: a chat exists as soon as either side writes.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private fail(action: string, error: { message: string; code?: string }): never {
    const message = String(error?.message ?? '');
    // The chat table, view or photo bucket is missing: the database has not
    // been migrated. Say so plainly in the server log.
    const notSetUp =
      ['42P01', 'PGRST205', 'PGRST200', '42703'].includes(String(error?.code ?? '')) ||
      /does not exist|schema cache|bucket not found/i.test(message);
    if (notSetUp) {
      this.logger.error(
        `${action} failed: ${message}. The chat is not set up in the database: run ` +
          'supabase/migrations/20261221020000_messenger_chat.sql in the Supabase SQL editor.',
      );
      throw new ServiceUnavailableException('Chat is being set up. Please try again later.');
    }
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Chat is not available right now');
  }

  // --- Customer -------------------------------------------------------------

  customerMessages(userId: string, position: Position = {}) {
    return this.readChat(userId, 'customer', position);
  }

  async sendAsCustomer(
    userId: string,
    input: MessageInput,
    image?: Express.Multer.File,
  ) {
    const { count, error } = await this.supabase.client
      .from('chat_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('sender_role', 'customer')
      .gte('created_at', new Date(Date.now() - 60_000).toISOString());
    if (error) this.fail('Check message rate', error);
    if ((count ?? 0) >= MAX_MESSAGES_PER_MINUTE) {
      throw new HttpException(
        'You are sending messages too fast. Please wait a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (image) {
      const { data: recent, error: imageError } = await this.supabase.client
        .from('chat_messages')
        .select('image_path')
        .eq('user_id', userId)
        .eq('sender_role', 'customer')
        .gte('created_at', new Date(Date.now() - 24 * 60 * 60_000).toISOString())
        .limit(500);
      if (imageError) this.fail('Check photo limit', imageError);
      const photos = (recent ?? []).filter((row: any) => row.image_path).length;
      if (photos >= MAX_IMAGES_PER_DAY) {
        throw new HttpException(
          'You have sent the most photos allowed today. Describe the problem in text, or try again tomorrow.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    return this.send(userId, userId, 'customer', input, image);
  }

  async unreadForCustomer(userId: string): Promise<number> {
    const { count, error } = await this.supabase.client
      .from('chat_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('sender_role', 'admin')
      .is('seen_at', null);
    if (error) this.fail('Count unread messages', error);
    return count ?? 0;
  }

  // --- Support --------------------------------------------------------------

  /** The inbox: one row per customer, most recent message first. */
  async listChats(
    filters: {
      search?: string;
      unread?: boolean;
      page?: number;
      limit?: number;
    } = {},
  ) {
    const page = Math.max(filters.page || 1, 1);
    const limit = Math.min(Math.max(filters.limit || 30, 1), 100);
    let query = this.supabase.client
      .from('support_chats')
      .select('*', { count: 'exact' });
    if (filters.unread) query = query.gt('unread_count', 0);
    const search = filters.search
      ?.replace(/[^\p{L}\p{M}\p{N}@._ -]/gu, '')
      .trim();
    if (search) {
      query = query.or(
        ['name', 'email', 'last_message']
          .map((column) => `${column}.ilike.%${search}%`)
          .join(','),
      );
    }
    const { data, error, count } = await query
      .order('last_message_at', { ascending: false })
      .range((page - 1) * limit, page * limit - 1);
    if (error) this.fail('List chats', error);
    return {
      data: data ?? [],
      pagination: {
        page,
        limit,
        total: count ?? 0,
        totalPages: Math.ceil((count ?? 0) / limit),
      },
    };
  }

  /** How many customers are waiting for someone to read their message. */
  async unreadForAdmin(): Promise<number> {
    const { count, error } = await this.supabase.client
      .from('support_chats')
      .select('user_id', { count: 'exact', head: true })
      .gt('unread_count', 0);
    if (error) this.fail('Count unread chats', error);
    return count ?? 0;
  }

  async adminMessages(userId: string, position: Position = {}) {
    const customer = await this.findCustomer(userId);
    return { customer, ...(await this.readChat(userId, 'admin', position)) };
  }

  async sendAsAdmin(
    userId: string,
    adminId: string,
    input: MessageInput,
    image?: Express.Multer.File,
  ) {
    await this.findCustomer(userId);
    const alreadyWaiting = await this.unreadForCustomer(userId);
    const message = await this.send(userId, adminId, 'admin', input, image);
    // One notification until the customer opens the chat, not one per message.
    if (alreadyWaiting === 0) {
      await this.notifications?.notifyUser(userId, {
        title: 'New message from support',
        message: message.body?.slice(0, 200) ?? 'Support sent you a photo.',
        actionUrl: '/dashboard/help',
      });
    }
    return message;
  }

  // --- Shared ---------------------------------------------------------------

  private async findCustomer(userId: string) {
    const { data, error } = await this.supabase.client
      .from('users')
      .select('id, name, email')
      .eq('id', userId)
      .maybeSingle();
    if (error) this.fail('Load customer', error);
    if (!data) throw new NotFoundException('Customer not found');
    return data;
  }

  private async send(
    userId: string,
    senderId: string,
    role: Role,
    input: MessageInput,
    image?: Express.Multer.File,
  ) {
    const body = input.body?.trim() || null;
    if (!body && !image) {
      throw new BadRequestException('Write a message or choose a photo');
    }
    if (input.orderId) await this.assertOwnOrder(userId, input.orderId);

    const imagePath = image ? await this.uploadImage(userId, image) : null;
    const { data, error } = await this.supabase.client
      .from('chat_messages')
      .insert({
        user_id: userId,
        sender_id: senderId,
        sender_role: role,
        body,
        image_path: imagePath,
        order_id: input.orderId ?? null,
      })
      .select(COLUMNS)
      .single();
    if (error) {
      if (imagePath) {
        await this.supabase.client.storage
          .from(IMAGE_BUCKET)
          .remove([imagePath]);
      }
      this.fail('Send message', error);
    }
    return (await this.present([data], role))[0];
  }

  private async assertOwnOrder(userId: string, orderId: string) {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select('id')
      .eq('id', orderId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) this.fail('Check order', error);
    if (!data) throw new BadRequestException('Order not found');
  }

  private async uploadImage(userId: string, image: Express.Multer.File) {
    const extension = detectImageExtension(image.buffer);
    const path = `${userId}/${randomUUID()}.${extension}`;
    const { error } = await this.supabase.client.storage
      .from(IMAGE_BUCKET)
      .upload(path, image.buffer, {
        contentType: IMAGE_CONTENT_TYPES[extension],
      });
    if (error) this.fail('Upload chat photo', error);
    return path;
  }

  /** Oldest to newest. Opening or polling a chat marks it seen. */
  private async readChat(userId: string, reader: Role, position: Position) {
    const other: Role = reader === 'customer' ? 'admin' : 'customer';
    const { before, after } = position;
    const limit = after ? POLL_LIMIT : PAGE_SIZE;

    let query = this.supabase.client
      .from('chat_messages')
      .select(COLUMNS)
      .eq('user_id', userId);
    if (after) {
      query = query.gt('created_at', await this.sentAt(userId, after));
    } else if (before) {
      query = query.lt('created_at', await this.sentAt(userId, before));
    }
    // Polling reads forward from the cursor; everything else reads backwards.
    const { data, error } = await query
      .order('created_at', { ascending: Boolean(after) })
      .limit(limit + 1);
    if (error) this.fail('Load messages', error);

    const rows: any[] = (data ?? []).slice(0, limit);
    if (!after) rows.reverse();
    if (rows.length > 0 && (after || !before)) {
      await this.markSeen(userId, other, rows.at(-1).created_at);
    }

    return {
      data: await this.present(rows, reader),
      has_more: (data ?? []).length > limit,
      /** Messages the reader sent up to this time have been seen. */
      seen_until: await this.seenUntil(userId, reader),
    };
  }

  private async sentAt(userId: string, messageId: string): Promise<string> {
    const { data, error } = await this.supabase.client
      .from('chat_messages')
      .select('created_at')
      .eq('id', messageId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) this.fail('Find message', error);
    if (!data) throw new BadRequestException('Message not found');
    return data.created_at;
  }

  /** Only up to what was loaded, so a message landing now stays unread. */
  private async markSeen(userId: string, sender: Role, until: string) {
    const { error } = await this.supabase.client
      .from('chat_messages')
      .update({ seen_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('sender_role', sender)
      .is('seen_at', null)
      .lte('created_at', until);
    if (error) this.logger.warn(`Mark seen failed: ${error.message}`);
  }

  private async seenUntil(userId: string, sender: Role) {
    const { data, error } = await this.supabase.client
      .from('chat_messages')
      .select('created_at')
      .eq('user_id', userId)
      .eq('sender_role', sender)
      .not('seen_at', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) this.fail('Load seen state', error);
    return (data?.created_at as string | undefined) ?? null;
  }

  private async present(rows: any[], reader: Role) {
    const paths = rows.map((row) => row.image_path).filter(Boolean);
    const links = new Map<string, string>();
    if (paths.length > 0) {
      const { data, error } = await this.supabase.client.storage
        .from(IMAGE_BUCKET)
        .createSignedUrls(paths, IMAGE_LINK_SECONDS);
      if (error) this.logger.warn(`Chat photo links failed: ${error.message}`);
      for (const link of data ?? []) {
        if (link.path && link.signedUrl) links.set(link.path, link.signedUrl);
      }
    }
    return rows.map((row) => ({
      id: row.id as string,
      sender_role: row.sender_role as Role,
      // Customers see that support replied, not which admin account did.
      ...(reader === 'admin' ? { sender_id: row.sender_id } : {}),
      body: row.body as string | null,
      has_image: Boolean(row.image_path),
      image_url: links.get(row.image_path) ?? null,
      order: row.orders ?? null,
      created_at: row.created_at as string,
      seen_at: (row.seen_at ?? null) as string | null,
    }));
  }
}
