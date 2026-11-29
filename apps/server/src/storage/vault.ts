import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VaultPayload {
  llmKeys: Record<string, string>;
  telegramApiHash?: string;
  telegramSession?: string;
  sttApiKey?: string;
  geminiAudioKey?: string;
  /** Environment variables (often API tokens) for each MCP server, keyed by server id. */
  mcpEnv?: Record<string, Record<string, string>>;
  /** API keys for the web_search tool (optional; DuckDuckGo is used without them). */
  webSearchKeys?: { brave?: string; tavily?: string };
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

export function maskSecret(raw: string | undefined | null): string | null {
  if (!raw) return null;
  if (raw.length <= 8) return '••••';
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

export function redactSecrets(text: string, knownSecrets: Array<string | undefined | null>): string {
  let out = text.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]');
  out = out.replace(/((?:x-api-key|x-goog-api-key|api_key|apiKey)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]');
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export class SecretVault {
  private readonly keyPath: string;
  private readonly vaultPath: string;
  private masterKey: Buffer;
  private cache: VaultPayload;

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.keyPath = path.join(dataDir, '.master.key');
    this.vaultPath = path.join(dataDir, 'secrets.enc.json');
    this.masterKey = this.loadOrCreateMasterKey();
    this.cache = this.loadVault();
  }

  private loadOrCreateMasterKey(): Buffer {
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length === 32) return buf;
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, key.toString('hex'), { mode: 0o600 });
    return key;
  }

  private loadVault(): VaultPayload {
    if (!fs.existsSync(this.vaultPath)) {
      return { llmKeys: {} };
    }
    const raw = fs.readFileSync(this.vaultPath, 'utf8');
    const env = JSON.parse(raw) as EncryptedEnvelope;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.masterKey,
      Buffer.from(env.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(env.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<VaultPayload>;
    return {
      llmKeys: parsed.llmKeys ?? {},
      telegramApiHash: parsed.telegramApiHash,
      telegramSession: parsed.telegramSession,
      sttApiKey: parsed.sttApiKey,
      geminiAudioKey: parsed.geminiAudioKey,
    };
  }

  private persist(): void {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const plaintext = JSON.stringify(this.cache);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    };
    fs.writeFileSync(this.vaultPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
  }

  getLlmKey(profileId: string): string | undefined {
    return this.cache.llmKeys[profileId];
  }

  setLlmKey(profileId: string, apiKey: string): void {
    this.cache.llmKeys[profileId] = apiKey;
    this.persist();
  }

  deleteLlmKey(profileId: string): void {
    delete this.cache.llmKeys[profileId];
    this.persist();
  }

  getTelegramSecrets(): { apiHash?: string; session?: string } {
    return {
      apiHash: this.cache.telegramApiHash,
      session: this.cache.telegramSession,
    };
  }

  setTelegramSecrets(next: { apiHash?: string; session?: string }): void {
    if (next.apiHash !== undefined) this.cache.telegramApiHash = next.apiHash;
    if (next.session !== undefined) this.cache.telegramSession = next.session;
    this.persist();
  }

  clearTelegramSecrets(): void {
    delete this.cache.telegramApiHash;
    delete this.cache.telegramSession;
    this.persist();
  }

  getSttKey(): string | undefined {
    return this.cache.sttApiKey;
  }

  setSttKey(apiKey: string): void {
    this.cache.sttApiKey = apiKey;
    this.persist();
  }

  deleteSttKey(): void {
    delete this.cache.sttApiKey;
    this.persist();
  }

  getGeminiAudioKey(): string | undefined {
    return this.cache.geminiAudioKey;
  }

  setGeminiAudioKey(apiKey: string): void {
    this.cache.geminiAudioKey = apiKey;
    this.persist();
  }

  deleteGeminiAudioKey(): void {
    delete this.cache.geminiAudioKey;
    this.persist();
  }

  getMcpEnv(serverId: string): Record<string, string> {
    return { ...(this.cache.mcpEnv?.[serverId] ?? {}) };
  }

  setMcpEnv(serverId: string, env: Record<string, string>): void {
    this.cache.mcpEnv = this.cache.mcpEnv ?? {};
    if (Object.keys(env).length === 0) {
      delete this.cache.mcpEnv[serverId];
    } else {
      this.cache.mcpEnv[serverId] = { ...env };
    }
    this.persist();
  }

  deleteMcpEnv(serverId: string): void {
    if (this.cache.mcpEnv?.[serverId]) {
      delete this.cache.mcpEnv[serverId];
      this.persist();
    }
  }

  getWebSearchKeys(): { brave?: string; tavily?: string } {
    return { ...(this.cache.webSearchKeys ?? {}) };
  }

  /** undefined leaves a key as is; an empty string removes it. */
  setWebSearchKeys(next: { brave?: string; tavily?: string }): void {
    const keys = { ...(this.cache.webSearchKeys ?? {}) };
    for (const name of ['brave', 'tavily'] as const) {
      const v = next[name];
      if (v === undefined) continue;
      if (v.trim()) keys[name] = v.trim();
      else delete keys[name];
    }
    this.cache.webSearchKeys = keys;
    this.persist();
  }

  getAllKnownSecrets(): string[] {
    const secrets = Object.values(this.cache.llmKeys);
    if (this.cache.telegramApiHash) secrets.push(this.cache.telegramApiHash);
    if (this.cache.telegramSession) secrets.push(this.cache.telegramSession);
    if (this.cache.sttApiKey) secrets.push(this.cache.sttApiKey);
    if (this.cache.geminiAudioKey) secrets.push(this.cache.geminiAudioKey);
    for (const k of Object.values(this.cache.webSearchKeys ?? {})) if (k) secrets.push(k);
    for (const env of Object.values(this.cache.mcpEnv ?? {})) {
      // Short values (ports, flags like "1") are not secrets and would over-redact output.
      for (const v of Object.values(env)) {
        if (v.length >= 8) secrets.push(v);
        // HTTP MCP headers: also hide the bare token behind "Bearer ".
        const bare = /^(?:bearer|token|basic)\s+(.+)$/i.exec(v.trim())?.[1];
        if (bare && bare.length >= 8) secrets.push(bare);
      }
    }
    return secrets;
  }
}
