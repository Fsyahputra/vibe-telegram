// Tiny Telegram Bot API client: long polling, HTML messages, inline keyboards.
// No dependencies — plain fetch.

const API = 'https://api.telegram.org';

export type InlineButton = { text: string; callback_data: string };
export type Keyboard = InlineButton[][];

export type TgUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { id: number; username?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; username?: string };
    message?: { message_id: number; chat: { id: number } };
  };
};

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
    if (!json.ok) throw new Error(`${method}: ${json.description ?? res.status}`);
    return json.result as T;
  }

  async sendMessage(chatId: number, html: string, keyboard?: Keyboard): Promise<number> {
    const msg = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: clamp(html),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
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
