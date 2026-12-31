// ============================================================
// Master password strength (#7487): an estimate of how hard a password is to guess, in bits.
// A password is read as the parts a guesser would try: common passwords, runs (abc, 1234,
// qwerty, aaaa), years, words, and only then single characters. So a long passphrase in small
// letters is strong and "P@ssw0rd2024!" isn't. Used by the create form and by the main process,
// which refuses a weak new password whatever the window says. Unlocking never checks this.
// ============================================================

export const MASTER_PASSWORD_MIN_LENGTH = 6;

export type PasswordStrength = 'weak' | 'fair' | 'good' | 'strong';

export interface StrengthResult {
  level: PasswordStrength;
  score: number; // 0-4
  label: string;
}

/** The most common passwords (and names and words they are built from), lower case, no spaces. */
const COMMON = new Set(
  `123456 1234567 12345678 123456789 1234567890 111111 000000 121212 123123 123321 112233 654321
  666666 696969 777777 888888 987654321 101010 131313 159753 147258369 147258 741852963 789456123
  password passwort passw0rd password1 password123 passwords passphrase pass1234 mypassword
  passwordpassword changeme changeit letmein welcome welcome1 welcome123 login admin admin123
  administrator root toor guest default master secret secret123 private access server vault nexus
  qwerty qwerty123 qwertyuiop qwertz azerty asdfgh asdfghjkl zxcvbn zxcvbnm 1q2w3e 1q2w3e4r
  1q2w3e4r5t 1qaz2wsx qazwsx qazwsxedc zaq12wsx q1w2e3 q1w2e3r4 abc123 abcd1234 a1b2c3 aa123456
  iloveyou ilovegod iloveme loveme lovely lover sunshine princess monkey dragon football baseball
  basketball soccer hockey superman batman spiderman pokemon starwars naruto minecraft fortnite
  shadow killer hunter hunter2 ranger buster tigger ginger pepper cookie cheese chocolate banana
  orange purple yellow silver golden diamond flower butterfly summer winter spring autumn
  monday friday january december michael michelle jennifer jessica jordan jordan23 joshua matthew
  daniel andrew anthony robert thomas charlie george ashley nicole amanda samantha hannah
  maggie bailey harley mustang corvette ferrari porsche mercedes yankees arsenal chelsea liverpool
  barcelona computer internet google samsung freedom trustno1 whatever nothing fuckyou fuckoff
  asshole biteme matrix merlin phoenix thunder tigers eagles cowboy angels angel blink182 junior
  correcthorsebatterystaple`.split(/\s+/)
);
const LONGEST_COMMON = Math.max(...[...COMMON].map((w) => w.length));
/** Shorter ones are too often a part of an ordinary word. */
const SHORTEST_COMMON_PART = 5;

const RUNS = [
  'abcdefghijklmnopqrstuvwxyz',
  '01234567890',
  'qwertyuiop',
  'qwertzuiop',
  'azertyuiop',
  'asdfghjkl',
  'zxcvbnm',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm',
  '!@#$%^&*()',
].flatMap((run) => [run, [...run].reverse().join('')]);

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i' };
const unleet = (text: string) => [...text].map((c) => LEET[c] ?? c).join('');

/** Length of the run (same character, or neighbours in the alphabet or on a keyboard) at `at`. */
function runLength(text: string, at: number): number {
  let same = 1;
  while (text[at + same] === text[at]) same++;
  let longest = same;
  for (const run of RUNS) {
    const start = run.indexOf(text[at]);
    if (start < 0) continue;
    let n = 1;
    while (start + n < run.length && run[start + n] === text[at + n]) n++;
    if (n > longest) longest = n;
  }
  return longest;
}

/** Length of the common password at `at` (also with 0 for o, @ for a, …), or 0. */
function commonLength(text: string, plain: string, at: number): number {
  for (let n = Math.min(LONGEST_COMMON, text.length - at); n >= SHORTEST_COMMON_PART; n--) {
    if (COMMON.has(text.slice(at, at + n)) || COMMON.has(plain.slice(at, at + n))) return n;
  }
  return 0;
}

const isLetter = (c: string | undefined) => c !== undefined && /\p{L}/u.test(c);

/** Bits for a run of letters: a word costs less per letter than letters picked at random. */
function letterBits(letters: string): number {
  const n = letters.length;
  const upper = [...letters].filter((c) => c !== c.toLowerCase()).length;
  const firstOnly = upper === 1 && letters[0] !== letters[0].toLowerCase();
  if (upper > 0 && upper < n && !firstOnly) return n * 5.7; // mixed case: not a word
  const capitals = upper > 0 ? 1 : 0;
  return (n <= 2 ? n * 4.7 : Math.max(9.4, n * 2.3)) + capitals;
}

/** The estimate, in bits. */
export function estimatePasswordBits(password: string): number {
  const lower = password.toLowerCase();
  // Lower-casing a few letters changes their length; those passwords are read as they are.
  const text = lower.length === password.length ? lower : password;
  const plain = unleet(text);
  const seen = new Set<string>();
  let bits = 0;

  // A part used before adds almost nothing.
  const add = (part: string, cost: number) => {
    bits += seen.has(part) ? Math.min(cost, 2) : cost;
    if (part.length > 1 || !/[\p{L}\d]/u.test(part)) seen.add(part);
  };

  let i = 0;
  while (i < text.length) {
    const common = commonLength(text, plain, i);
    const run = runLength(text, i);
    if (common >= SHORTEST_COMMON_PART && common >= run) {
      const part = password.slice(i, i + common);
      add(text.slice(i, i + common), COMMON.has(part) ? 8 : 10);
      i += common;
      continue;
    }
    if (run >= 3) {
      add(text.slice(i, i + run), 5 + Math.log2(run));
      i += run;
      continue;
    }
    if (/^(19|20)\d\d/.test(text.slice(i))) {
      add(text.slice(i, i + 4), 7);
      i += 4;
      continue;
    }
    if (isLetter(text[i])) {
      let end = i + 1;
      while (
        isLetter(text[end]) &&
        commonLength(text, plain, end) === 0 &&
        runLength(text, end) < 4
      ) {
        end++;
      }
      add(text.slice(i, end), letterBits(password.slice(i, end)));
      i = end;
      continue;
    }
    add(text[i], /\d/.test(text[i]) ? 3.3 : 5);
    i++;
  }
  return bits;
}

/** One of the most common passwords, also with other capitals, spaces or 0-for-o swaps. */
export function isCommonPassword(password: string): boolean {
  const text = password.toLowerCase().replace(/[\s_-]+/g, '');
  return COMMON.has(text) || COMMON.has(unleet(text));
}

export function calculatePasswordStrength(password: string): StrengthResult {
  if (!password) return { level: 'weak', score: 0, label: 'Weak' };
  const bits = isCommonPassword(password) ? 0 : estimatePasswordBits(password);
  if (bits >= 50) return { level: 'strong', score: 4, label: 'Strong' };
  if (bits >= 37) return { level: 'good', score: 3, label: 'Good' };
  if (bits >= 25) return { level: 'fair', score: 2, label: 'Fair' };
  return { level: 'weak', score: 1, label: 'Weak' };
}

/** Why a password can't be a new master password, or null when it can. */
export function masterPasswordProblem(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MASTER_PASSWORD_MIN_LENGTH) {
    return `Too weak to use: at least ${MASTER_PASSWORD_MIN_LENGTH} characters, and rated Strong.`;
  }
  if (isCommonPassword(password)) {
    return 'Too weak to use: this is one of the most common passwords.';
  }
  if (calculatePasswordStrength(password).level !== 'strong') {
    return 'Too weak to use: it must be rated Strong. Four or more unrelated words work well.';
  }
  return null;
}
