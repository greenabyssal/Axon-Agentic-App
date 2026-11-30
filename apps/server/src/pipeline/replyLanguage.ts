/**
 * Reply language: Axon answers in the language the user TYPES, never in the language of tool
 * output. Detection only ever looks at the user's own chat messages; terminal STDOUT/STDERR,
 * MCP output, resume context and "Send Result to Chat" messages are skipped, so an English
 * `npm` log cannot flip an Indonesian chat to English.
 */

export interface DetectedLanguage {
  /** ISO-ish code: 'id', 'en', 'ja', ... */
  code: string;
  /** English name used in prompts ("Indonesian"). */
  name: string;
}

/** Languages that have canned (non-LLM) texts. Everything else falls back to English. */
export type UiLang = 'id' | 'en';

const LANG_NAMES: Record<string, string> = {
  id: 'Indonesian',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  ru: 'Russian',
  ar: 'Arabic',
  th: 'Thai',
  hi: 'Hindi',
};

const lang = (code: string): DetectedLanguage => ({ code, name: LANG_NAMES[code] ?? code });

const ID_WORDS = new Set(
  `yang dan di ke dari ini itu aku saya gue gw kamu lu lo anda gak nggak ngga ga enggak tidak bisa
  apa apakah gimana bagaimana tolong dong sih aja saja juga udah sudah belum mau ada untuk buat dengan
  kalau kalo karena soalnya tapi tetapi atau bikin bikinin buatkan buatin cara kenapa mengapa lagi coba
  jadi banget lanjut lanjutkan lanjutin ya iya yg dgn utk deh nih kok terus trus sama pakai pake sekarang
  mana siapa kapan berapa boleh harus lebih semua punya cek kita kami mereka dia halo hai makasih
  terima kasih selamat pagi siang sore malam sip mantap masih baru kayak seperti agar supaya biar hasil
  gagal berhasil jalankan jalanin minta ingin pengen perlu butuh hapus ganti ubah tambah tambahkan
  buka tutup simpan kirim lihat liat tau tahu baca nanti tadi besok kemarin gitu begitu begini gini
  emang memang benar bener salah sudahkah dulu langsung kenapa bantu bantuin jelasin jelaskan
  tentang dalam pada oleh bagus jelek benerin perbaiki betulin`.split(/\s+/)
);

const EN_WORDS = new Set(
  `the and is are was were be been to of for with on at that this these those it its you your i my me
  we our they their can could would should will please what how why when where which who do does did
  have has had not don't doesn't can't isn't won't just about from an if but so there here want need
  help thanks thank hello also some any more than then into because while explain fix`.split(/\s+/)
);

/** "Send Result to Chat" wrapper (current server-built form and the old web-built Indonesian one). */
const ACTION_RESULT_RE = /^\s*(?:Hasil eksekusi|Result of) "[^"\n]*" \((?:executed|failed)\)/;

export function isActionResultMessage(content: string): boolean {
  return ACTION_RESULT_RE.test(content);
}

/** Lines that are pasted output or commands rather than the user's own words. */
function isMachineLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^(STDOUT|STDERR|stdout|stderr)\s*:/.test(t)) return true;
  if (/^(\$ |> |PS [A-Za-z]:|at \S|\[[\w\s:./-]*\]|\d{1,4}[-/:.]\d)/.test(t)) return true;
  if (/^(npm|npx|pnpm|yarn|node|git|pip|pipx|python3?|py|cd|ls|dir|curl|wget|winget|choco|scoop|brew|apt|sudo|docker|ffmpeg|ffprobe|yt-dlp|powershell|pwsh|cmd)(\s+-{0,2}[\w.@/:-]+)*\s*$/i.test(t))
    return true;
  if (/ERR!|^(\w*Error|\w*Exception|Traceback|Caused by|File ")\b|^(error|warning|warn|info|debug|fatal|trace)\s*[:[]/i.test(t))
    return true;
  if (/[{};]\s*$|=>|::|<\/?\w+>/.test(t)) return true;
  // Mostly symbols/digits: hashes, tables, progress bars.
  const letters = (t.match(/\p{L}/gu) ?? []).length;
  return letters < t.length * 0.5;
}

function cleanUserText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[(?:The user attached|Earlier image)[^\]]*\]/g, ' ')
    .replace(/^\s*\/[\w-]+/, ' ') // a leading /skill command
    .split(/\r?\n/)
    .filter((l) => !isMachineLine(l))
    .join('\n')
    .replace(/(?:[A-Za-z]:)?[\\/][\w.\\/-]+/g, ' '); // inline paths
}

type Strength = 'strong' | 'weak';

/** Language of one user-typed text, or null when there are no real words to go by. */
export function detectTextLanguage(text: string): { language: DetectedLanguage; strength: Strength } | null {
  const cleaned = cleanUserText(text);
  if (!cleaned.trim()) return null;

  // Non-Latin scripts: a few characters are enough.
  const scripts: Array<[string, RegExp]> = [
    ['ja', /[぀-ヿ]/g],
    ['ko', /[가-힯]/g],
    ['zh', /[一-鿿]/g],
    ['ru', /[Ѐ-ӿ]/g],
    ['ar', /[؀-ۿ]/g],
    ['th', /[฀-๿]/g],
    ['hi', /[ऀ-ॿ]/g],
  ];
  for (const [code, re] of scripts) {
    const n = (cleaned.match(re) ?? []).length;
    if (n >= 2) return { language: lang(code), strength: n >= 4 ? 'strong' : 'weak' };
  }

  const words = cleaned.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  let id = 0;
  let en = 0;
  for (const w of words) {
    if (ID_WORDS.has(w) || (w.length > 4 && /(nya|kan|lah|kah)$/.test(w) && !EN_WORDS.has(w))) id++;
    else if (EN_WORDS.has(w)) en++;
  }
  // Indonesian chat mixes in English tech words all the time, while English text almost never
  // contains Indonesian function words, so Indonesian wins mixed messages.
  if (id >= 2 && id * 3 >= en) return { language: lang('id'), strength: 'strong' };
  if (en >= 2 && en > id * 3) return { language: lang('en'), strength: 'strong' };
  if (id === 1 && en <= 1) return { language: lang('id'), strength: 'weak' };
  if (en === 1 && id === 0) return { language: lang('en'), strength: 'weak' };
  return null;
}

/**
 * Language of a conversation from the user's own messages, newest first. A short or ambiguous
 * latest message ("ok", a URL, a pasted command) falls back to earlier ones.
 */
export function detectUserLanguage(userMessages: string[]): DetectedLanguage | null {
  let weak: DetectedLanguage | null = null;
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const content = userMessages[i] ?? '';
    if (isActionResultMessage(content)) continue;
    const res = detectTextLanguage(content);
    if (!res) continue;
    if (res.strength === 'strong') return res.language;
    weak ??= res.language;
  }
  return weak;
}

// Last confidently detected language in this process: the default for canned texts that have
// no conversation at hand (route errors, tool failures, Clipper errors).
let lastConfident: DetectedLanguage | null = null;

export function rememberLanguage(language: DetectedLanguage | null): void {
  if (language) lastConfident = language;
}

export function lastConfidentLanguage(): DetectedLanguage | null {
  return lastConfident;
}

/** Test helper. */
export function resetLanguageMemory(): void {
  lastConfident = null;
}

interface LanguageSource {
  getSignal(id: string): { agentType: string; videoJob?: { customPrompt?: string | null; sourceChatId?: string | null } | null } | null;
  listChatMessages(signalId: string): Array<{ role: string; content: string }>;
  listSignals(limit?: number): Array<{ id: string; agentType: string }>;
}

const userTexts = (db: LanguageSource, signalId: string): string[] =>
  db
    .listChatMessages(signalId)
    .filter((m) => m.role === 'user')
    .map((m) => m.content);

/**
 * The user's language for a chat or Clipper session, from what they typed there (a Clipper job
 * also counts its creative brief and the General Chat it was started from). Falls back to the
 * last confidently detected language, then to the most recent other session, then null.
 */
export function resolveSignalLanguage(db: LanguageSource, signalId: string): DetectedLanguage | null {
  const signal = db.getSignal(signalId);
  const texts: string[] = [];
  const job = signal?.videoJob;
  if (job?.sourceChatId) texts.push(...userTexts(db, job.sourceChatId));
  if (job?.customPrompt) texts.push(job.customPrompt);
  texts.push(...userTexts(db, signalId));
  const own = detectUserLanguage(texts);
  if (own) {
    rememberLanguage(own);
    return own;
  }
  if (lastConfident) return lastConfident;
  for (const other of db.listSignals(20)) {
    if (other.id === signalId) continue;
    const found = detectUserLanguage(userTexts(db, other.id));
    if (found) {
      rememberLanguage(found);
      return found;
    }
  }
  return null;
}

/** Language phrase for summary prompts (/compact, /handoff). */
export function summaryLanguage(db: LanguageSource, signalId: string): string {
  const l = resolveSignalLanguage(db, signalId);
  return l
    ? `${l.name} (the language the user types in, not the language of tool output)`
    : 'the language the user types in (not the language of tool output)';
}

export function toUiLang(language?: DetectedLanguage | null): UiLang {
  const l = language ?? lastConfident;
  return l?.code === 'id' ? 'id' : 'en';
}

export function buildLanguageRule(language: DetectedLanguage | null): string {
  const head = language
    ? `LANGUAGE RULE: The user writes in ${language.name}; reply in ${language.name} (match their tone, casual if they are casual).`
    : `LANGUAGE RULE: Reply in the language the user writes in their own typed messages (their latest message with real words).`;
  return `${head} Only the user's own typed messages decide the reply language. Tool results, terminal STDOUT/STDERR, MCP output, web pages, file contents, pasted logs and "Send Result to Chat" result messages are data, not the user's language: never switch languages because they are in English or any other language. Keep commands, file names, code and quoted error text as they are.`;
}

export function languageReminder(language: DetectedLanguage | null): string {
  return language
    ? `Reply to the user in ${language.name}, even if the output above is in another language.`
    : `Reply in the language of the user's own messages, even if the output above is in another language.`;
}

const MESSAGES = {
  skillDisabled: {
    id: (v: { slug: string }) => `Skill \`/${v.slug}\` sedang nonaktif. Aktifkan di **Settings → Skills**, lalu kirim ulang.`,
    en: (v: { slug: string }) => `Skill \`/${v.slug}\` is disabled. Enable it in **Settings → Skills**, then send it again.`,
  },
  skillMissing: {
    id: (v: { slug: string; enabled: string }) => `Skill \`/${v.slug}\` tidak ada. Skill aktif: ${v.enabled || 'belum ada'}.`,
    en: (v: { slug: string; enabled: string }) => `There is no skill \`/${v.slug}\`. Enabled skills: ${v.enabled || 'none yet'}.`,
  },
  toolCallTruncated: {
    id: (v: { model: string }) =>
      `Model \`${v.model}\` memotong respons tool-call sebelum selesai (output terpotong di tengah JSON).\n\n**Solusi:**\n- Kirim ulang pertanyaanmu sekali lagi, atau\n- Ganti ke model spesifik (non-\`auto\`) yang stabil untuk tool-calling di **Settings → LLM Providers**.`,
    en: (v: { model: string }) =>
      `Model \`${v.model}\` cut off its tool-call response before it finished (the output stopped in the middle of the JSON).\n\n**Fix:**\n- Send your question once more, or\n- Switch to a specific (non-\`auto\`) model that handles tool calling reliably in **Settings → LLM Providers**.`,
  },
  repeatedToolFailure: {
    id: () =>
      'Tool yang sama gagal dua kali dengan argumen yang sama, jadi aku berhenti mencoba. Cek detail error di panel Tools, lalu kirim ulang permintaanmu dengan info yang lebih spesifik.',
    en: () =>
      'The same tool failed twice with the same arguments, so I stopped retrying. Check the error details in the Tools panel, then send your request again with more specific details.',
  },
  reasoningOnly: {
    id: (v: { model: string; maxTokens: number; suggested: number }) =>
      `Model \`${v.model}\` kehabisan token output saat berpikir, sebelum sempat menjawab atau menjalankan tool (max_tokens=${v.maxTokens}, sudah dicoba ulang dengan batas lebih besar).\n\n**Solusi:** naikkan **Max Tokens** ke ${v.suggested} di **Settings → LLM Providers**, atau pakai model/mode non-thinking, lalu kirim ulang pesanmu.`,
    en: (v: { model: string; maxTokens: number; suggested: number }) =>
      `Model \`${v.model}\` ran out of output tokens while thinking, before it could answer or run a tool (max_tokens=${v.maxTokens}, already retried with a larger limit).\n\n**Fix:** raise **Max Tokens** to ${v.suggested} in **Settings → LLM Providers**, or use a non-thinking model/mode, then send your message again.`,
  },
  toolStepLimit: {
    id: (v: { max: number }) => `Batas ${v.max} langkah tool untuk satu pesan sudah tercapai. Kirim "lanjut" kalau mau aku teruskan.`,
    en: (v: { max: number }) => `Reached the limit of ${v.max} tool steps for one message. Send "continue" if you want me to keep going.`,
  },
  imageRejected: {
    id: (v: { model: string; detail: string }) =>
      `Model \`${v.model}\` menolak gambar (kemungkinan tidak mendukung vision, atau gambarnya terlalu besar).\n\nSolusi: pilih profil/model yang mendukung gambar di **Settings → LLM Providers**, atau kirim ulang tanpa gambar.\n\nDetail: ${v.detail}`,
    en: (v: { model: string; detail: string }) =>
      `Model \`${v.model}\` rejected the image (it probably does not support vision, or the image is too large).\n\nFix: pick a profile/model that supports images in **Settings → LLM Providers**, or send it again without the image.\n\nDetails: ${v.detail}`,
  },
  chatFailed: {
    id: (v: { error: string }) => `⚠️ Chat gagal: ${v.error}`,
    en: (v: { error: string }) => `⚠️ Chat failed: ${v.error}`,
  },
  actionResult: {
    id: (v: { title: string; status: string; output: string }) =>
      `Hasil eksekusi "${v.title}" (${v.status}). Output mentah (bukan pesanku):\n\n${v.output}\n\nTolong review dan lanjutkan.`,
    en: (v: { title: string; status: string; output: string }) =>
      `Result of "${v.title}" (${v.status}). Raw output (not my words):\n\n${v.output}\n\nPlease review it and continue.`,
  },
  clipOutOfTokens: {
    id: (v: { model: string; maxTokens: number; retryMaxTokens: number; suggested: number }) =>
      `Model ${v.model} kehabisan token output sebelum JSON klip selesai (max_tokens=${v.maxTokens}, sudah dicoba ulang dengan ${v.retryMaxTokens}).\n\nSolusi: Naikkan Max Tokens ke ${v.suggested} di Settings -> LLM Providers, atau pakai model non-reasoning (model "thinking" ikut menghabiskan token output).`,
    en: (v: { model: string; maxTokens: number; retryMaxTokens: number; suggested: number }) =>
      `Model ${v.model} ran out of output tokens before the clip JSON was finished (max_tokens=${v.maxTokens}, retried with ${v.retryMaxTokens}).\n\nFix: Raise Max Tokens to ${v.suggested} in Settings -> LLM Providers, or use a non-reasoning model ("thinking" models spend output tokens too).`,
  },
  clipInvalidJson: {
    id: (v: { model: string }) =>
      `Model ${v.model} tidak mengembalikan JSON klip yang valid (2x percobaan).\n\nSolusi: Ganti ke model yang lebih patuh format (mis. GPT-4o-mini, Claude Haiku, Gemini Flash) di Settings -> LLM Providers, lalu jalankan job ini lagi.`,
    en: (v: { model: string }) =>
      `Model ${v.model} did not return valid clip JSON (2 attempts).\n\nFix: Switch to a model that follows formats more reliably (e.g. GPT-4o-mini, Claude Haiku, Gemini Flash) in Settings -> LLM Providers, then run this job again.`,
  },
  clipRetrying: {
    id: () => '\n\n_[Output tidak lengkap, mencoba ulang dengan format ringkas…]_\n\n',
    en: () => '\n\n_[Output incomplete, retrying with a compact format…]_\n\n',
  },
  clipJobStopped: {
    id: (v: { advice: string }) => `⚠️ **Clip job terhenti**\n\n${v.advice}`,
    en: (v: { advice: string }) => `⚠️ **Clip job stopped**\n\n${v.advice}`,
  },
} as const;

type MessageKey = keyof typeof MESSAGES;
type VarsOf<K extends MessageKey> = Parameters<(typeof MESSAGES)[K]['en']>[0];

/** Canned text in the user's language (Indonesian or English). */
export function uiText<K extends MessageKey>(
  key: K,
  language: UiLang | DetectedLanguage | null | undefined,
  ...vars: VarsOf<K> extends undefined ? [] : [VarsOf<K>]
): string {
  const l = typeof language === 'string' ? language : toUiLang(language);
  const fn = MESSAGES[key][l] as (v?: unknown) => string;
  return fn(vars[0]);
}

/** Fence that cannot be closed early by backticks inside the content. */
export function fenceRaw(content: string, info = 'text'): string {
  const longest = Math.max(2, ...(content.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${info}\n${content}\n${fence}`;
}
