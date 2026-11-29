import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import type {
  TelegramAuthState,
  TelegramDialog,
  TelegramStatus,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { maskSecret, redactSecrets, type SecretVault } from '../storage/vault.js';
import type { WsHub } from '../ws/hub.js';
import type { AnalysisOrchestrator } from '../pipeline/orchestrator.js';

export interface IncomingTelegramMessage {
  chatId: string;
  chatTitle: string;
  messageId: string;
  text: string;
}

export interface MtprotoClientLike {
  startInteractive(handlers: {
    phoneNumber: () => Promise<string>;
    phoneCode: () => Promise<string>;
    password: () => Promise<string>;
    onError: (err: Error) => Promise<boolean> | boolean;
  }): Promise<string>;
  connectSaved(): Promise<void>;
  disconnect(): Promise<void>;
  getDialogs(): Promise<TelegramDialog[]>;
  onMessage(cb: (ev: IncomingTelegramMessage) => void | Promise<void>): void;
}

export type ClientFactory = (opts: {
  apiId: number;
  apiHash: string;
  session: string;
}) => MtprotoClientLike;

function createGramJsClient(opts: {
  apiId: number;
  apiHash: string;
  session: string;
}): MtprotoClientLike {
  const client = new TelegramClient(new StringSession(opts.session), opts.apiId, opts.apiHash, {
    connectionRetries: 5,
  });

  return {
    async startInteractive(handlers) {
      await client.start({
        phoneNumber: handlers.phoneNumber,
        phoneCode: handlers.phoneCode,
        password: handlers.password,
        onError: async (err) => Boolean(await handlers.onError(err)),
      });
      return String(client.session.save() ?? '');
    },
    async connectSaved() {
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        throw new Error('Saved Telegram session expired; please sign in again');
      }
    },
    async disconnect() {
      await client.disconnect();
    },
    async getDialogs() {
      const rawDialogs = await client.getDialogs({ limit: 200 });
      const results: TelegramDialog[] = [];
      for (const d of rawDialogs) {
        const id = d.id !== undefined ? String(d.id) : '';
        if (!id) continue;
        const type: TelegramDialog['type'] = d.isChannel
          ? 'channel'
          : d.isGroup
            ? 'group'
            : 'user';
        const entity = d.entity as { username?: string; megagroup?: boolean } | undefined;
        results.push({
          id,
          title: d.title || d.name || id,
          username: entity?.username ?? null,
          type: entity?.megagroup ? 'supergroup' : type,
          isWatched: false,
        });
      }
      return results;
    },
    onMessage(cb) {
      client.addEventHandler(async (event: NewMessageEvent) => {
        const msg = event.message;
        const text = msg?.message ?? '';
        if (!text.trim()) return;
        const chatId =
          event.chatId !== undefined
            ? String(event.chatId)
            : msg.peerId
              ? String(msg.peerId)
              : '';
        if (!chatId) return;
        let chatTitle = chatId;
        try {
          const chat = await event.getChat();
          const named = chat as { title?: string; username?: string } | undefined;
          chatTitle = named?.title || named?.username || chatId;
        } catch {
          // Fallback to chatId
        }
        await cb({
          chatId,
          chatTitle,
          messageId: String(msg.id),
          text,
        });
      }, new NewMessage({}));
    },
  };
}

export class TelegramService {
  private readonly db: AppDatabase;
  private readonly vault: SecretVault;
  private readonly wsHub: WsHub;
  private readonly orchestrator: AnalysisOrchestrator;
  private readonly clientFactory: ClientFactory;

  private client: MtprotoClientLike | null = null;
  private state: TelegramAuthState = 'disconnected';
  private error: string | null = null;

  private pendingCode: { resolve: (v: string) => void; reject: (e: Error) => void } | null =
    null;
  private pendingPassword: { resolve: (v: string) => void; reject: (e: Error) => void } | null =
    null;
  private stateWaiters: Array<{
    targets: TelegramAuthState[];
    resolve: (s: TelegramStatus) => void;
  }> = [];

  constructor(deps: {
    db: AppDatabase;
    vault: SecretVault;
    wsHub: WsHub;
    orchestrator: AnalysisOrchestrator;
    clientFactory?: ClientFactory;
  }) {
    this.db = deps.db;
    this.vault = deps.vault;
    this.wsHub = deps.wsHub;
    this.orchestrator = deps.orchestrator;
    this.clientFactory = deps.clientFactory ?? createGramJsClient;
  }

  getStatus(): TelegramStatus {
    const cfg = this.db.getTelegramConfig();
    return {
      state: this.state,
      phoneMasked: cfg.phoneMasked,
      watchedCount: cfg.selectedDialogIds.length,
      error: this.error,
    };
  }

  private setState(state: TelegramAuthState, error: string | null = null): void {
    this.state = state;
    this.error = error;
    const status = this.getStatus();
    this.wsHub.broadcast({ type: 'telegram:status', payload: status });
    const remaining: typeof this.stateWaiters = [];
    for (const waiter of this.stateWaiters) {
      if (waiter.targets.includes(state)) {
        waiter.resolve(status);
      } else {
        remaining.push(waiter);
      }
    }
    this.stateWaiters = remaining;
  }

  private waitForState(targets: TelegramAuthState[], timeoutMs = 15000): Promise<TelegramStatus> {
    if (targets.includes(this.state)) {
      return Promise.resolve(this.getStatus());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stateWaiters = this.stateWaiters.filter((w) => w !== waiter);
        reject(new Error(`Timed out waiting for Telegram state (${targets.join(', ')})`));
      }, timeoutMs);
      const waiter = {
        targets,
        resolve: (status: TelegramStatus) => {
          clearTimeout(timer);
          resolve(status);
        },
      };
      this.stateWaiters.push(waiter);
    });
  }

  private attachListener(client: MtprotoClientLike): void {
    client.onMessage(async (ev) => {
      const cfg = this.db.getTelegramConfig();
      if (!cfg.selectedDialogIds.includes(ev.chatId)) return;
      try {
        await this.orchestrator.ingestTelegramMessage({
          channelId: ev.chatId,
          channelName: ev.chatTitle,
          messageId: ev.messageId,
          rawText: ev.text,
        });
      } catch (err) {
        console.error('Telegram message ingestion failed:', err);
      }
    });
  }

  async initFromSavedSession(): Promise<void> {
    const cfg = this.db.getTelegramConfig();
    const secrets = this.vault.getTelegramSecrets();
    if (!cfg.apiId || !secrets.apiHash || !secrets.session) {
      this.setState('disconnected');
      return;
    }

    this.setState('connecting');
    const client = this.clientFactory({
      apiId: cfg.apiId,
      apiHash: secrets.apiHash,
      session: secrets.session,
    });
    try {
      await client.connectSaved();
      this.client = client;
      this.attachListener(client);
      this.setState('connected');
    } catch (err) {
      const safeMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.vault.getAllKnownSecrets()
      );
      this.setState('error', safeMsg);
    }
  }

  async startAuth(input: {
    apiId: number;
    apiHash: string;
    phone: string;
  }): Promise<TelegramStatus> {
    await this.cleanupClientOnly();

    const phoneMasked = maskSecret(input.phone);
    this.db.updateTelegramConfig({ apiId: input.apiId, phoneMasked });
    this.vault.setTelegramSecrets({ apiHash: input.apiHash });

    const client = this.clientFactory({
      apiId: input.apiId,
      apiHash: input.apiHash,
      session: '',
    });
    this.client = client;
    this.setState('connecting');

    void client
      .startInteractive({
        phoneNumber: async () => input.phone,
        phoneCode: () =>
          new Promise<string>((resolve, reject) => {
            if (this.client !== client) {
              reject(new Error('RESTART_AUTH'));
              return;
            }
            this.pendingCode = { resolve, reject };
            this.setState('awaiting_code');
          }),
        password: () =>
          new Promise<string>((resolve, reject) => {
            if (this.client !== client) {
              reject(new Error('RESTART_AUTH'));
              return;
            }
            this.pendingPassword = { resolve, reject };
            this.setState('awaiting_password');
          }),
        onError: async (err) => {
          if (this.client !== client) return true;
          const safeMsg = redactSecrets(err.message, this.vault.getAllKnownSecrets());
          this.setState('error', safeMsg);
          return true;
        },
      })
      .then((sessionString) => {
        if (this.client !== client) return;
        this.vault.setTelegramSecrets({ session: sessionString });
        this.attachListener(client);
        this.setState('connected');
      })
      .catch((err) => {
        if (this.client !== client) return;
        const rawMsg = err instanceof Error ? err.message : String(err);
        if (rawMsg === 'AUTH_USER_CANCEL' && this.state === 'error') {
          return;
        }
        const safeMsg = redactSecrets(rawMsg, this.vault.getAllKnownSecrets());
        this.setState('error', safeMsg);
      });

    return this.waitForState(['awaiting_code', 'connected', 'error']);
  }

  async submitCode(code: string): Promise<TelegramStatus> {
    if (!this.pendingCode) {
      throw new Error('Telegram is not awaiting an OTP code');
    }
    const { resolve } = this.pendingCode;
    this.pendingCode = null;
    this.setState('connecting');
    resolve(code.trim());
    return this.waitForState(['awaiting_password', 'connected', 'error']);
  }

  async submitPassword(password: string): Promise<TelegramStatus> {
    if (!this.pendingPassword) {
      throw new Error('Telegram is not awaiting a 2FA password');
    }
    const { resolve } = this.pendingPassword;
    this.pendingPassword = null;
    this.setState('connecting');
    resolve(password);
    return this.waitForState(['connected', 'error']);
  }

  private async cleanupClientOnly(): Promise<void> {
    const prevClient = this.client;
    this.client = null;
    this.pendingCode?.reject(new Error('RESTART_AUTH'));
    this.pendingCode = null;
    this.pendingPassword?.reject(new Error('RESTART_AUTH'));
    this.pendingPassword = null;
    if (prevClient) {
      try {
        await prevClient.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
  }

  async stop(): Promise<void> {
    await this.cleanupClientOnly();
    this.setState('disconnected');
  }

  async disconnect(): Promise<TelegramStatus> {
    await this.cleanupClientOnly();
    this.vault.clearTelegramSecrets();
    this.db.updateTelegramConfig({ phoneMasked: null, selectedDialogIds: [] });
    this.setState('disconnected');
    return this.getStatus();
  }

  async listDialogs(): Promise<TelegramDialog[]> {
    if (!this.client || this.state !== 'connected') {
      throw new Error('Connect Telegram first to list channels and groups');
    }
    const watched = new Set(this.db.getTelegramConfig().selectedDialogIds);
    const dialogs = await this.client.getDialogs();
    return dialogs.map((d) => ({ ...d, isWatched: watched.has(d.id) }));
  }

  setWatchlist(dialogIds: string[]): TelegramStatus {
    const unique = [...new Set(dialogIds.map((id) => id.trim()).filter(Boolean))];
    this.db.updateTelegramConfig({ selectedDialogIds: unique });
    const status = this.getStatus();
    this.wsHub.broadcast({ type: 'telegram:status', payload: status });
    return status;
  }
}
