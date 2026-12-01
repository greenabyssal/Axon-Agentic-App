import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Bundled render assets (apps/server/assets): the caption font and Noto emoji PNGs.
 * libass cannot draw color emoji, so emoji are overlaid as pictures by ffmpeg.
 */

/** Family name stored inside assets/fonts/Nunito-Black.ttf (a static instance of the variable font). */
export const CAPTION_FONT_FAMILY = 'Nunito ExtraLight Black';

export function assetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/media and dist/media both sit two levels below apps/server.
  const candidates = [path.resolve(here, '..', '..', 'assets'), path.resolve(process.cwd(), 'apps', 'server', 'assets')];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}

export function captionFontsDir(): string {
  return path.join(assetsDir(), 'fonts');
}

interface EmojiEntry {
  emoji: string;
  code: string;
  /** Spoken words (English + Indonesian) that bring this emoji up in "auto" mode. */
  words: string[];
}

/** One entry per bundled PNG. Only strong, specific words: common words would spam emoji. */
const EMOJI: EmojiEntry[] = [
  { emoji: '😂', code: '1f602', words: ['lol', 'haha', 'hahaha', 'lmao', 'funny', 'wkwk', 'wkwkwk', 'ngakak', 'lucu'] },
  { emoji: '🤣', code: '1f923', words: ['rofl', 'hilarious', 'dying'] },
  { emoji: '😭', code: '1f62d', words: ['cry', 'crying', 'cried', 'nangis', 'sedih', 'sad'] },
  { emoji: '😱', code: '1f631', words: ['scream', 'screaming', 'scared', 'scary', 'terrified', 'takut', 'serem', 'nooo', 'noooo'] },
  { emoji: '😳', code: '1f633', words: ['embarrassing', 'awkward', 'malu'] },
  { emoji: '🤯', code: '1f92f', words: ['insane', 'mindblowing', 'crazy', 'gila', 'unbelievable'] },
  { emoji: '💀', code: '1f480', words: ['dead', 'died', 'die', 'killed', 'kill', 'mati', 'mampus', 'rip', 'skull'] },
  { emoji: '🔥', code: '1f525', words: ['fire', 'lit', 'burning', 'burn', 'kebakar'] },
  { emoji: '🐊', code: '1f40a', words: ['crocodile', 'croc', 'alligator', 'gator', 'buaya'] },
  { emoji: '🦈', code: '1f988', words: ['shark', 'hiu'] },
  { emoji: '🐍', code: '1f40d', words: ['snake', 'ular'] },
  { emoji: '🐶', code: '1f436', words: ['dog', 'puppy', 'anjing'] },
  { emoji: '🐱', code: '1f431', words: ['cat', 'kitten', 'kucing'] },
  { emoji: '🐷', code: '1f437', words: ['pig', 'babi'] },
  { emoji: '🐔', code: '1f414', words: ['chicken', 'ayam'] },
  { emoji: '🦍', code: '1f98d', words: ['gorilla', 'monkey', 'monyet'] },
  { emoji: '🦁', code: '1f981', words: ['lion', 'singa'] },
  { emoji: '🐻', code: '1f43b', words: ['bear', 'beruang'] },
  { emoji: '🐐', code: '1f410', words: ['goat', 'legend', 'legendary'] },
  { emoji: '🚗', code: '1f697', words: ['car', 'cars', 'mobil', 'drive', 'driving'] },
  { emoji: '🚁', code: '1f681', words: ['helicopter', 'heli', 'helikopter'] },
  { emoji: '🚤', code: '1f6a4', words: ['boat', 'perahu', 'kapal'] },
  { emoji: '🚓', code: '1f693', words: ['police', 'cop', 'cops', 'polisi'] },
  { emoji: '🚨', code: '1f6a8', words: ['wanted', 'siren', 'alarm', 'emergency'] },
  { emoji: '🔫', code: '1f52b', words: ['gun', 'shoot', 'shooting', 'shot', 'pistol', 'tembak'] },
  { emoji: '💣', code: '1f4a3', words: ['bomb', 'bom'] },
  { emoji: '💥', code: '1f4a5', words: ['boom', 'explode', 'exploded', 'explosion', 'meledak', 'ledak', 'crash', 'tabrak'] },
  { emoji: '💰', code: '1f4b0', words: ['money', 'cash', 'uang', 'duit', 'million', 'millions', 'juta'] },
  { emoji: '🤑', code: '1f911', words: ['rich', 'kaya'] },
  { emoji: '💸', code: '1f4b8', words: ['broke', 'expensive', 'mahal', 'bangkrut'] },
  { emoji: '🎮', code: '1f3ae', words: ['game', 'gaming', 'gamer', 'controller'] },
  { emoji: '🏆', code: '1f3c6', words: ['win', 'won', 'winner', 'victory', 'champion', 'menang', 'juara'] },
  { emoji: '👑', code: '1f451', words: ['king', 'queen', 'raja', 'ratu'] },
  { emoji: '💯', code: '1f4af', words: ['perfect', 'facts', 'hundred', 'sempurna'] },
  { emoji: '👀', code: '1f440', words: ['look', 'looking', 'sus', 'suspicious', 'lihat', 'liat'] },
  { emoji: '🤔', code: '1f914', words: ['hmm', 'hmmm', 'think', 'thinking', 'mikir', 'wonder'] },
  { emoji: '😎', code: '1f60e', words: ['cool', 'keren', 'swag'] },
  { emoji: '🥶', code: '1f976', words: ['cold', 'freezing', 'frozen', 'dingin'] },
  { emoji: '🥵', code: '1f975', words: ['hot', 'panas', 'sweating'] },
  { emoji: '😡', code: '1f621', words: ['angry', 'mad', 'furious', 'marah', 'kesel'] },
  { emoji: '😴', code: '1f634', words: ['sleep', 'sleeping', 'tired', 'tidur', 'ngantuk', 'boring'] },
  { emoji: '🤡', code: '1f921', words: ['clown', 'stupid', 'dumb', 'idiot', 'bodoh', 'goblok'] },
  { emoji: '🙏', code: '1f64f', words: ['please', 'pray', 'praying', 'tolong', 'plis', 'pls'] },
  { emoji: '👍', code: '1f44d', words: ['nice', 'mantap', 'bagus'] },
  { emoji: '👏', code: '1f44f', words: ['clap', 'bravo', 'congrats', 'congratulations'] },
  { emoji: '💪', code: '1f4aa', words: ['strong', 'muscle', 'gym', 'kuat'] },
  { emoji: '💖', code: '1f496', words: ['love', 'cinta', 'sayang'] },
  { emoji: '💔', code: '1f494', words: ['heartbroken', 'heartbreak', 'patah'] },
  { emoji: '🎉', code: '1f389', words: ['party', 'celebrate', 'birthday', 'pesta', 'selamat'] },
  { emoji: '⚡', code: '26a1', words: ['fast', 'speed', 'quick', 'cepat', 'ngebut'] },
  { emoji: '🏃', code: '1f3c3', words: ['run', 'running', 'ran', 'escape', 'lari', 'kabur'] },
  { emoji: '😈', code: '1f608', words: ['evil', 'devil', 'jahat'] },
  { emoji: '👿', code: '1f47f', words: ['demon', 'setan'] },
  { emoji: '👻', code: '1f47b', words: ['ghost', 'hantu'] },
  { emoji: '🧟', code: '1f9df', words: ['zombie', 'zombies'] },
  { emoji: '👽', code: '1f47d', words: ['alien', 'aliens', 'ufo'] },
  { emoji: '🤖', code: '1f916', words: ['robot', 'bot'] },
  { emoji: '🍕', code: '1f355', words: ['pizza'] },
  { emoji: '🍔', code: '1f354', words: ['burger', 'food', 'hungry', 'makan', 'laper', 'lapar'] },
  { emoji: '🍜', code: '1f35c', words: ['noodles', 'ramen', 'mie', 'bakso'] },
  { emoji: '🍿', code: '1f37f', words: ['popcorn', 'movie', 'film'] },
  { emoji: '⏰', code: '23f0', words: ['late', 'telat', 'deadline', 'hurry'] },
  { emoji: '❓', code: '2753', words: ['why', 'kenapa', 'huh'] },
  { emoji: '😮', code: '1f62e', words: ['wow', 'whoa', 'woah', 'waw'] },
  { emoji: '🙄', code: '1f644', words: ['whatever', 'bruh', 'ugh'] },
  { emoji: '😬', code: '1f62c', words: ['yikes', 'oops', 'cringe', 'waduh'] },
  { emoji: '🤝', code: '1f91d', words: ['deal', 'team', 'partner'] },
  { emoji: '🧠', code: '1f9e0', words: ['smart', 'brain', 'genius', 'pintar', 'pinter'] },
  { emoji: '🌊', code: '1f30a', words: ['water', 'ocean', 'sea', 'swim', 'swimming', 'laut', 'renang'] },
  { emoji: '🏠', code: '1f3e0', words: ['home', 'house', 'rumah'] },
  { emoji: '🎯', code: '1f3af', words: ['target', 'aim', 'headshot', 'bullseye'] },
  { emoji: '❄️', code: '2744', words: ['snow', 'ice', 'salju', 'es'] },
  { emoji: '🌈', code: '1f308', words: ['rainbow', 'pelangi'] },
  { emoji: '📸', code: '1f4f8', words: ['photo', 'picture', 'camera', 'foto', 'kamera'] },
  { emoji: '🎵', code: '1f3b5', words: ['song', 'music', 'sing', 'singing', 'lagu', 'musik', 'nyanyi'] },
  { emoji: '🛑', code: '1f6d1', words: ['stop', 'berhenti', 'stopp'] },
  { emoji: '✅', code: '2705', words: ['correct', 'yes', 'yesss', 'done', 'benar', 'betul'] },
  { emoji: '❌', code: '274c', words: ['wrong', 'nope', 'salah', 'fail', 'failed', 'gagal'] },
  { emoji: '💤', code: '1f4a4', words: ['zzz', 'asleep'] },
  { emoji: '💦', code: '1f4a6', words: ['sweat', 'splash', 'wet', 'basah'] },
  { emoji: '😢', code: '1f622', words: ['tear', 'tears', 'upset'] },
  { emoji: '😅', code: '1f605', words: ['nervous', 'phew', 'hehe', 'awkwardly'] },
  { emoji: '😍', code: '1f60d', words: ['beautiful', 'gorgeous', 'cantik', 'ganteng'] },
  { emoji: '🥰', code: '1f970', words: ['cute', 'lovely', 'imut', 'gemes'] },
  { emoji: '🤫', code: '1f92b', words: ['secret', 'quiet', 'shh', 'shhh', 'rahasia', 'diam'] },
  { emoji: '🥴', code: '1f974', words: ['drunk', 'dizzy', 'mabuk', 'pusing'] },
  { emoji: '😵', code: '1f635', words: ['knocked', 'pingsan'] },
  { emoji: '🥱', code: '1f971', words: ['yawn', 'bored'] },
  { emoji: '🤮', code: '1f92e', words: ['gross', 'disgusting', 'vomit', 'jijik', 'muntah'] },
  { emoji: '👋', code: '1f44b', words: ['bye', 'goodbye', 'dadah'] },
];

const BY_EMOJI = new Map<string, EmojiEntry>();
const BY_WORD = new Map<string, EmojiEntry>();
for (const e of EMOJI) {
  BY_EMOJI.set(e.emoji, e);
  BY_EMOJI.set(e.emoji.replace(/️/g, ''), e);
  for (const w of e.words) if (!BY_WORD.has(w)) BY_WORD.set(w, e);
}

/** Every emoji the renderer can draw, in list order. */
export function availableEmojis(): string[] {
  return EMOJI.map((e) => e.emoji);
}

export function isKnownEmoji(emoji: string): boolean {
  return BY_EMOJI.has(emoji.trim());
}

/** Absolute path of the PNG for an emoji, or null when it is not bundled. */
export function emojiFile(emoji: string): string | null {
  const e = BY_EMOJI.get(emoji.trim());
  return e ? path.join(assetsDir(), 'emoji', `${e.code}.png`) : null;
}

export const normalizeWord = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9']/g, '')
    .replace(/'s$/, '');

/** Matches a spoken word against a keyword: exact, or a plural (-s / -es). */
function wordMatches(spoken: string, keyword: string): boolean {
  return spoken === keyword || spoken === `${keyword}s` || spoken === `${keyword}es`;
}

/**
 * The emoji for one spoken word: user pairs first (any mode but off), then the built-in list
 * (auto mode only). Null = no emoji for this word.
 */
export function emojiForWord(
  text: string,
  mode: 'auto' | 'listed',
  custom: Array<{ word: string; emoji: string }>
): string | null {
  const w = normalizeWord(text);
  if (!w) return null;
  for (const c of custom) {
    const k = normalizeWord(c.word);
    if (k && wordMatches(w, k) && isKnownEmoji(c.emoji)) return c.emoji.trim();
  }
  if (mode !== 'auto') return null;
  const direct = BY_WORD.get(w) ?? (w.endsWith('es') ? BY_WORD.get(w.slice(0, -2)) : undefined) ?? (w.endsWith('s') ? BY_WORD.get(w.slice(0, -1)) : undefined);
  return direct?.emoji ?? null;
}
