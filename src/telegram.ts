// Tiny Telegram Bot API client: long polling, HTML messages, inline keyboards.
// No dependencies — plain fetch.

const API = 'https://api.telegram.org';

export type InlineButton = { text: string; callback_data: string };
export type Keyboard = InlineButton[][];

/** A persistent keyboard: rows of plain labels, shown under the input field. */
export type ReplyKeyboard = string[][];

export type ReplyKeyboardOptions = {
  /** Keep the keyboard visible when the user taps it (default true). */
  persistent?: boolean;
  /** Hint text inside the input field. */
  placeholder?: string;
  /** Ask the client to show a single-use keyboard. */
  oneTime?: boolean;
  /** Deliver without a notification sound (used when swapping the keyboard in place). */
  silent?: boolean;
};

/** A file on its way to Telegram. */
export type TgUpload = { name: string; bytes: Uint8Array; mimeType?: string };

function replyMarkup(rows: ReplyKeyboard, opts: ReplyKeyboardOptions) {
  return {
    keyboard: rows.map((row) => row.map((text) => ({ text }))),
    resize_keyboard: true,
    is_persistent: opts.persistent ?? true,
    one_time_keyboard: opts.oneTime ?? false,
    ...(opts.placeholder ? { input_field_placeholder: opts.placeholder.slice(0, 64) } : {}),
  };
}

/** Any file Telegram hands us: photo size, document, voice, audio, video. */
export type TgFileRef = {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  duration?: number;
  width?: number;
  height?: number;
};

export type TgUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { id: number; username?: string };
    text?: string;
    /** Caption text of a media message. */
    caption?: string;
    /** Telegram sends several sizes; the last one is the largest. */
    photo?: TgFileRef[];
    document?: TgFileRef;
    voice?: TgFileRef;
    audio?: TgFileRef;
    video?: TgFileRef;
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; username?: string };
    message?: { message_id: number; chat: { id: number } };
  };
};

/** An API failure, carrying Telegram's `retry_after` when it is a rate limit (429). */
export class TelegramError extends Error {
  /** Seconds Telegram asked us to wait, when this is a 429. */
  retryAfter?: number;
  constructor(message: string, retryAfter?: number) {
    super(message);
    this.name = 'TelegramError';
    this.retryAfter = retryAfter;
  }
}

export class Telegram {
  private offset = 0;
  private token: string;

  constructor(token: string) {
    this.token = token;
  }

  private async call<T = any>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json: any = await res.json();
    if (!json.ok) {
      const description = String(json.description ?? res.status);
      // "Too Many Requests: retry after 124" — the caller must wait, not retry at once.
      const wait = /retry after (\d+)/i.exec(description);
      throw new TelegramError(`${method}: ${description}`, wait ? Number(wait[1]) : undefined);
    }
    return json.result as T;
  }

  async sendMessage(
    chatId: number,
    html: string,
    keyboard?: Keyboard,
    reply?: ReplyKeyboardOptions & { rows: ReplyKeyboard },
  ): Promise<number> {
    const markup = keyboard
      ? { reply_markup: { inline_keyboard: keyboard } }
      : reply
        ? { reply_markup: replyMarkup(reply.rows, reply) }
        : {};
    const msg = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: clamp(html),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(reply?.silent ? { disable_notification: true } : {}),
      ...markup,
    });
    return msg.message_id;
  }

  /** Show (or refresh) the persistent keyboard, attached to one message. */
  async sendWithReply(chatId: number, html: string, rows: ReplyKeyboard, opts: ReplyKeyboardOptions = {}): Promise<number> {
    return this.sendMessage(chatId, html, undefined, { rows, ...opts });
  }

  /**
   * Swap the persistent keyboard in place. Telegram only accepts a keyboard attached to a
   * message, so this sends a silent one-line placeholder and deletes it again — the keyboard
   * outlives the message it arrived with, so nothing stays in the chat.
   */
  async refreshReplyKeyboard(chatId: number, rows: ReplyKeyboard, opts: ReplyKeyboardOptions = {}): Promise<void> {
    const id = await this.sendWithReply(chatId, '·', rows, { ...opts, silent: true });
    await new Promise((r) => setTimeout(r, 400));
    await this.deleteMessage(chatId, id);
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch {
      /* already gone, or too old for the bot to delete */
    }
  }

  /** React to a message with one emoji; `null` clears the reaction. */
  async react(chatId: number, messageId: number, emoji: string | null): Promise<void> {
    await this.call('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    });
  }

  /** Show "typing…" under the chat title; Telegram clears it after ~5 seconds. */
  async sendChatAction(chatId: number, action = 'typing'): Promise<void> {
    await this.call('sendChatAction', { chat_id: chatId, action });
  }

  /** Look up a file so it can be downloaded. */
  async getFile(fileId: string): Promise<{ file_id: string; file_path?: string; file_size?: number }> {
    return this.call('getFile', { file_id: fileId });
  }

  /** Download a file by the `file_path` that `getFile` returned. Bots are limited to 20 MB. */
  async downloadFile(filePath: string): Promise<Uint8Array> {
    const res = await fetch(`${API}/file/bot${this.token}/${filePath}`);
    if (!res.ok) throw new TelegramError(`download: ${res.status} ${res.statusText}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Upload bytes as a document (multipart; `FormData`/`Blob` are built into Node 22). */
  async sendDocument(chatId: number, file: TgUpload, caption?: string): Promise<number> {
    return this.uploadFile('sendDocument', 'document', chatId, file, caption);
  }

  /** Upload bytes as a photo. Telegram recompresses; use `sendDocument` to keep the original. */
  async sendPhoto(chatId: number, file: TgUpload, caption?: string): Promise<number> {
    return this.uploadFile('sendPhoto', 'photo', chatId, file, caption);
  }

  private async uploadFile(
    method: string,
    field: string,
    chatId: number,
    file: TgUpload,
    caption?: string,
  ): Promise<number> {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append(field, new Blob([file.bytes], file.mimeType ? { type: file.mimeType } : {}), file.name);
    if (caption) {
      form.append('caption', clamp(caption));
      form.append('parse_mode', 'HTML');
    }
    const res = await fetch(`${API}/bot${this.token}/${method}`, { method: 'POST', body: form });
    const json: any = await res.json();
    if (!json.ok) {
      const description = String(json.description ?? res.status);
      const wait = /retry after (\d+)/i.exec(description);
      throw new TelegramError(`${method}: ${description}`, wait ? Number(wait[1]) : undefined);
    }
    return (json.result as { message_id: number }).message_id;
  }

  /** Hide the persistent keyboard. */
  async hideReplyKeyboard(chatId: number, html: string): Promise<number> {
    const msg = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: clamp(html),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { remove_keyboard: true },
    });
    return msg.message_id;
  }

  async editMessage(chatId: number, messageId: number, html: string, keyboard?: Keyboard): Promise<void> {
    try {
      await this.call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: clamp(html),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    } catch (e: any) {
      // "message is not modified" is normal while streaming.
      if (!String(e.message).includes('not modified')) throw e;
    }
  }

  async answerCallback(id: string, text?: string) {
    try {
      await this.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) });
    } catch {
      /* callback may have expired */
    }
  }

  async editMarkup(chatId: number, messageId: number, keyboard: Keyboard | undefined, html?: string) {
    try {
      if (html !== undefined) {
        await this.editMessage(chatId, messageId, html, keyboard);
        return;
      }
      await this.call('editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : { reply_markup: { inline_keyboard: [] } }),
      });
    } catch {
      /* message may be gone */
    }
  }

  async setMyCommands(commands: { command: string; description: string }[]) {
    await this.call('setMyCommands', { commands });
  }

  /** Long-poll forever; yields updates. */
  async *poll(signal: AbortSignal): AsyncGenerator<TgUpdate> {
    while (!signal.aborted) {
      let updates: TgUpdate[] = [];
      try {
        updates = await this.call<TgUpdate[]>('getUpdates', {
          offset: this.offset,
          timeout: 30,
          allowed_updates: ['message', 'callback_query'],
        });
      } catch (e: any) {
        console.error(`[telegram] getUpdates failed: ${e.message}`);
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      for (const u of updates) {
        this.offset = u.update_id + 1;
        yield u;
      }
    }
  }
}

const MAX = 4000;
function clamp(html: string): string {
  return html.length <= MAX ? html : html.slice(0, MAX - 20) + '\n\n<i>…truncated</i>';
}

export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function code(text: string): string {
  return `<code>${esc(text)}</code>`;
}
