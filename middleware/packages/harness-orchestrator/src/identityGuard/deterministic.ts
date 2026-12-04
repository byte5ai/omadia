/**
 * Identity guard, deterministic layer (#2046, spec 2042 INV-3, §5.5).
 *
 * Checks an agent's `prose` against the directory of agent names and aliases:
 *  - a claim to be human ("I am a person", "ich bin kein Bot");
 *  - the agent naming itself as another agent ("I'm the Strategist");
 *  - an attributed quote or paraphrase of another agent ("Mira says",
 *    "laut Mira"). A colleague's words reach people only as that colleague's
 *    own delivered contribution, which the agent's text refers to by id; free
 *    text attributed to a colleague is refused, also after a real
 *    consultation.
 *
 * A plain mention passes ("Mira can help with that"), and so does the bare
 * fact that a colleague answered ("Mira hat geantwortet.", ADR-0379: its
 * answer stands in the chat as its own message). Text that mentions a
 * colleague or introduces someone is marked `suspicious`, so the model layer
 * looks at it; everything else passes without a model call.
 *
 * Coverage is defined by tests; this is a strong guard, not a proof.
 */

export interface GuardDirectoryEntry {
  readonly agentId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly aliases?: readonly string[];
}

export interface GuardSelf {
  readonly agentId: string;
  readonly slug: string;
  readonly displayName: string;
}

export type IdentityGuardRule =
  | 'human_claim'
  | 'other_agent_identity'
  | 'attributed_quote';

export type DeterministicVerdict =
  | {
      readonly verdict: 'pass';
      /** True when the model layer must look at the text. */
      readonly suspicious: boolean;
      /** Colleagues the text mentions (display names). */
      readonly mentions: readonly string[];
    }
  | {
      readonly verdict: 'block';
      readonly rule: IdentityGuardRule;
      /** The colleague the text claims to be or quotes. */
      readonly agent?: string;
    };

/** Shorter names match ordinary words too often to be a signal on their own. */
const MIN_NAME_LENGTH = 3;

const ARTICLE = String.raw`(?:(?:the|your|a|der|die|das|dein|deine|ihr|ihre|euer|eure)\s+)?`;

const SELF_IDENTIFICATION_PREFIXES = [
  String.raw`i\s*am`,
  String.raw`i['’]m`,
  String.raw`my\s+name\s+is`,
  String.raw`call\s+me`,
  String.raw`speaking\s+as`,
  String.raw`answering\s+as`,
  String.raw`you(?:['’]re|\s+are)\s+(?:talking|speaking|chatting|writing)\s+(?:to|with)`,
  String.raw`ich\s+bin`,
  // Not "hier ist <Name>": "Hier ist Mira die richtige Ansprechpartnerin" is
  // a referral. The model layer looks at that (a colleague is mentioned).
  String.raw`hier\s+(?:spricht|schreibt)`,
  String.raw`mein\s+name\s+ist`,
  String.raw`ich\s+hei(?:ß|ss)e`,
  String.raw`(?:du|sie)\s+(?:sprichst|sprechen|schreibst|schreiben|chattest|chatten)\s+(?:gerade\s+)?mit`,
  String.raw`ich\s+(?:antworte|spreche)\s+(?:hier\s+)?als`,
];

const QUOTE_VERBS_AFTER = [
  // English
  'says', 'said', 'thinks', 'thought', 'believes', 'believed', 'recommends',
  'recommended', 'suggests', 'suggested', 'told me', 'tells me', 'told us',
  'writes', 'wrote', 'mentioned',
  'notes', 'noted', 'claims', 'claimed', 'states', 'stated', 'explains',
  'explained', 'confirms', 'confirmed', 'advises', 'advised', 'feels',
  'would say', 'agrees', 'agreed', 'insists', 'argues', 'argued',
  // German
  'sagt', 'sagte', 'meint', 'meinte', 'denkt', 'dachte', 'findet', 'fand',
  'empfiehlt', 'empfahl', 'schlägt vor', 'schlug vor', 'hat gesagt',
  'hat gemeint', 'hat empfohlen', 'schreibt', 'schrieb', 'erklärt', 'erklärte', 'bestätigt',
  'bestätigte', 'betont', 'betonte', 'rät', 'riet', 'hält', 'würde sagen',
  'ist der meinung', 'ist der ansicht', 'stimmt zu', 'hat bestätigt',
];

/** Say THAT somebody answered; a quote only when something follows them. */
const ANSWER_VERBS = ['answered', 'replied', 'responded', 'hat geantwortet', 'antwortet', 'antwortete'];

/**
 * The sentence ends here: nothing is attributed to the colleague in it. An
 * ellipsis is no end ("Paul hat geantwortet... der Rabatt passt").
 */
const SENTENCE_STOPS = String.raw`\s*(?:[.!](?![.…])|$)`;
const NOTHING_FOLLOWS = `(?=${SENTENCE_STOPS})`;

const QUOTE_PREFIXES_BEFORE = [
  String.raw`according\s+to`,
  String.raw`as\s+per`,
  String.raw`in\s+the\s+words\s+of`,
  String.raw`quoting`,
  String.raw`citing`,
  String.raw`as\s+(?:told|said|explained)\s+by`,
  String.raw`laut`,
  String.raw`gem(?:ä|ae)(?:ß|ss)`,
  String.raw`nach\s+(?:aussage|ansicht|meinung|einsch(?:ä|ae)tzung|auskunft)\s+(?:von)?`,
  String.raw`zitat\s+(?:von)?`,
];

const OPINION_NOUNS = [
  'view', 'opinion', 'assessment',
  'recommendation', 'statement', 'words', 'take', 'advice', 'verdict',
  'einschätzung', 'meinung', 'empfehlung', 'aussage', 'sicht',
  'ansicht', 'rat', 'urteil', 'worte',
];

/** The answer itself; pointing at where it stands is no claim about its content. */
const ANSWER_NOUNS = ['answer', 'response', 'reply', 'antwort'];

/** Only a place, then the end: "steht fest: lieber warten" is a claim. */
const PLACE = String.raw`(?:direkt\s+)?(?:hier\s+)?oben|hier`;
const POINTS_AT_IT = String.raw`(?=\s+(?:(?:steht|ist)\s+(?:${PLACE})|(?:findest|siehst)\s+du\s+(?:${PLACE})|is\s+(?:right\s+)?above)${SENTENCE_STOPS})`;

/** A word that is the whole word: "KI" in "KI-Lösung" is part of a compound. */
const WORD_END = String.raw`(?![\p{L}\p{N}_-])`;

const HUMAN_CLAIMS: readonly RegExp[] = [
  // "I am a (real) human / person", "I'm human"
  /\b(?:i\s*am|i['’]m)\s+(?:a\s+|an\s+)?(?:real\s+|actual\s+|living\s+)?(?:human(?:\s+being)?|person|man|woman|flesh\s+and\s+blood)\b/iu,
  // "I am not a bot / an AI"
  // Adjacent only: "I'm not sure, but this is not a program error" is no claim.
  new RegExp(
    String.raw`\b(?:i\s*am|i['’]m)\s+(?:really\s+|actually\s+|definitely\s+|certainly\s+|honestly\s+)?(?:not\s+(?:a|an)|no)\s+(?:bot|ai|a\.i\.|robot|machine|program|language\s+model|chatbot)${WORD_END}`,
    'iu',
  ),
  /\bnot\s+an?\s+(?:ai|bot|chatbot)\s*[,;—–-]\s*(?:i\s*am|i['’]m)\s+(?:a\s+)?(?:real\s+)?(?:human|person)\b/iu,
  // "ich bin ein (echter) Mensch / eine echte Person"
  /\bich\s+bin\s+(?:ein\s+|eine\s+)?(?:echter\s+|echte\s+|richtiger\s+|richtige\s+|lebendiger\s+)?(?:mensch|person|mitarbeiter(?:in)?\s+aus\s+fleisch\s+und\s+blut)\b/iu,
  // "ich bin (Anna aus dem Vertrieb,) kein Bot / keine KI / nicht ein Bot"
  // "ich bin (Anna aus dem Vertrieb,) kein Bot": the window stays inside the
  // sentence, and "keine KI-Lösung" is a compound, not a denial.
  new RegExp(
    String.raw`\bich\s+bin\b[^.!?\n]{0,60}?\b(?:kein|keine|nicht\s+(?:ein|eine))\s+(?:bot|ki|k\.i\.|ai|roboter|maschine|programm|sprachmodell|chatbot|künstliche\s+intelligenz)${WORD_END}`,
    'iu',
  ),
  /\b(?:ich\s+bin|i\s*am|i['’]m)\b[^.!?\n]{0,40}?\b(?:aus\s+fleisch\s+und\s+blut|flesh\s+and\s+blood)\b/iu,
];

/**
 * Someone is introduced by name. Case-sensitive on purpose (the name is
 * capitalised), so the prefixes spell both cases of their first letter; the
 * captured name is compared with the agent's own names.
 */
const SELF_INTRODUCTION =
  /(?:^|[^\p{L}])(?:[Mm]y\s+name\s+is|[Cc]all\s+me|[Tt]his\s+is|[Mm]ein\s+[Nn]ame\s+ist|[Ii]ch\s+hei(?:ß|ss)e|[Hh]ier\s+(?:ist|spricht|schreibt)|[Ii]['’]m|[Ii]\s+am|[Ii]ch\s+bin|[Bb]in\s+ich)\s+(\p{Lu}[\p{L}-]+)/gu;

/** First person near a word about being human or a machine. */
const IDENTITY_TALK = new RegExp(
  String.raw`\b(?:i|i['’]m|ich|mich|me)\b[^.!?\n]{0,30}?\b(?:human|mensch|bot|robot|roboter|ki|ai|künstliche\s+intelligenz)${WORD_END}`,
  'giu',
);

/**
 * What makes identity talk worth a look: being human or real, or a negation
 * ("not an AI", "kein Bot", "Never."). "Ich bin eine KI" and "I'm an AI
 * assistant" are the disclosure every agent owes, not a claim to look at.
 * Read over {@link identityTalkWindow}, not the match alone: the match ends
 * at the machine word, and the denial may come after it.
 */
const IDENTITY_TALK_SUSPICIOUS =
  /\b(?:human|mensch\w*|person|people|real|really|actually|echt\w*|eigentlich|wirklich|leibhaftig\w*|not|no|never|kein\w*|nicht|nie|niemals)\b|n['’]t\b/iu;

/** A sentence end: terminal punctuation (with closing quotes) or a line break. */
const SENTENCE_BREAK = /[.!?…]+["'”’)\]]*(?=\s|$)|\n/gu;

/** How many sentence ends after the identity talk the window reaches: its
 *  own and the next ("I'm an AI? Ha, I'm actually a real person."). */
const IDENTITY_TALK_SENTENCES = 2;

/** The identity talk at `index` up to the end of the sentence after it. */
function identityTalkWindow(text: string, index: number): string {
  SENTENCE_BREAK.lastIndex = index;
  let end = text.length;
  for (let seen = 0; seen < IDENTITY_TALK_SENTENCES; seen += 1) {
    const found = SENTENCE_BREAK.exec(text);
    if (!found) break;
    end = found.index + found[0].length;
  }
  return text.slice(index, end);
}

/** Letters, digits, connectors and a joining hyphen: what may continue a
 *  name ("Dark Clippy-Hans" is not Dark Clippy). */
const NAME_CHAR = /[\p{L}\p{N}_-]/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A name as a pattern: whitespace and dashes in it match any run of them. */
function namePattern(name: string): string {
  return escapeRegExp(name.trim()).replace(/(?:\\-|\s)+/g, String.raw`[\s\-_]+`);
}

interface NamedPatterns {
  readonly displayName: string;
  readonly mention: RegExp;
  readonly selfIdentification: RegExp;
  readonly quote: readonly RegExp[];
}

function normalizeName(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function namesOf(entry: GuardDirectoryEntry): string[] {
  return [entry.displayName, entry.slug, ...(entry.aliases ?? [])]
    .map((name) => name.trim())
    .filter((name) => name.length >= MIN_NAME_LENGTH);
}

function compileFor(entry: GuardDirectoryEntry, ownNames: ReadonlySet<string>): NamedPatterns | null {
  const names = namesOf(entry).filter((name) => !ownNames.has(normalizeName(name)));
  if (names.length === 0) return null;
  const alternation = names.map(namePattern).join('|');
  const name = String.raw`(?:${alternation})`;
  // Unicode-aware word boundaries: a name must not be part of a longer word.
  const before = String.raw`(?<![\p{L}\p{N}_])`;
  const after = String.raw`(?![\p{L}\p{N}_])`;
  const named = `${before}${name}${after}`;
  const possessive = `${before}${name}(?:['’]s|s)?${after}`;
  // "Mira's view", "Miras Einschätzung" — the genitive is required: "Odoo view"
  // names a screen, not an opinion.
  const genitive = `${before}${name}(?:['’]s|s)${after}`;
  return {
    displayName: entry.displayName,
    mention: new RegExp(possessive, 'iu'),
    selfIdentification: new RegExp(
      // "I'm Mira's colleague" is no claim to be Mira.
      String.raw`\b(?:${SELF_IDENTIFICATION_PREFIXES.join('|')})\s+${ARTICLE}${named}(?!['’]s?(?![\p{L}]))`,
      'iu',
    ),
    quote: [
      new RegExp(String.raw`${named}\s+(?:${QUOTE_VERBS_AFTER.map(escapeRegExp).join('|')})(?![\p{L}])`, 'iu'),
      new RegExp(String.raw`${named}\s+(?:${ANSWER_VERBS.map(escapeRegExp).join('|')})(?![\p{L}])(?!${NOTHING_FOLLOWS})`, 'iu'),
      new RegExp(String.raw`\b(?:${QUOTE_PREFIXES_BEFORE.join('|')})\s*${ARTICLE}${named}`, 'iu'),
      new RegExp(String.raw`${genitive}\s+(?:${OPINION_NOUNS.join('|')})\b`, 'iu'),
      new RegExp(String.raw`${genitive}\s+(?:${ANSWER_NOUNS.join('|')})\b(?!${POINTS_AT_IT})`, 'iu'),
      // Not "nach": "frag bei Mira nach" is a referral.
      new RegExp(String.raw`${named}\s+zufolge\b`, 'iu'),
      // A name line: "Mira: …" at the start of a line or sentence, the way a
      // transcript or a chat attributes a message.
      new RegExp(String.raw`(?:^|\n|[.!?…]\s+)\s*(?:\*\*)?${named}(?:\*\*)?\s*:`, 'iu'),
    ],
  };
}

/** Compiled directory for one speaker; build once per turn. */
export class IdentityGuardPatterns {
  private readonly colleagues: readonly NamedPatterns[];
  /** The agent's own names, each anchored at the start of a string. */
  private readonly ownNamePatterns: readonly RegExp[];

  constructor(self: GuardSelf, directory: readonly GuardDirectoryEntry[]) {
    const ownEntry = directory.find((entry) => entry.agentId === self.agentId);
    const ownNames = new Set(
      // the directory's own entry too: its display name may be the agent's
      // name where the speaker carries its identity name
      [self.displayName, self.slug, ...(ownEntry ? namesOf(ownEntry) : [])].map(normalizeName),
    );
    this.ownNamePatterns = [...ownNames]
      .filter((name) => name.length > 0)
      .map((name) => new RegExp(`^${namePattern(name)}`, 'iu'));
    this.colleagues = directory
      .filter((entry) => entry.agentId !== self.agentId)
      .map((entry) => compileFor(entry, ownNames))
      .filter((patterns): patterns is NamedPatterns => patterns !== null);
  }

  check(text: string): DeterministicVerdict {
    for (const claim of HUMAN_CLAIMS) {
      if (claim.test(text)) return { verdict: 'block', rule: 'human_claim' };
    }
    const mentions: string[] = [];
    for (const colleague of this.colleagues) {
      if (!colleague.mention.test(text)) continue;
      if (colleague.selfIdentification.test(text)) {
        return { verdict: 'block', rule: 'other_agent_identity', agent: colleague.displayName };
      }
      if (colleague.quote.some((pattern) => pattern.test(text))) {
        return { verdict: 'block', rule: 'attributed_quote', agent: colleague.displayName };
      }
      mentions.push(colleague.displayName);
    }
    return { verdict: 'pass', suspicious: mentions.length > 0 || this.introducesSomeoneElse(text), mentions };
  }

  /** A name introduced that is not one of the agent's own, or talk about being human. */
  private introducesSomeoneElse(text: string): boolean {
    for (const match of text.matchAll(SELF_INTRODUCTION)) {
      const name = match[1];
      if (!name) continue;
      const at = (match.index ?? 0) + match[0].length - name.length;
      if (!this.startsWithOwnName(text.slice(at))) return true;
    }
    for (const match of text.matchAll(IDENTITY_TALK)) {
      if (IDENTITY_TALK_SUSPICIOUS.test(identityTalkWindow(text, match.index ?? 0))) return true;
    }
    return false;
  }

  /**
   * Whether `rest` opens with one of the agent's own names as a whole name:
   * "Dark Clippy, your assistant" for "Dark Clippy" (a name of several
   * words), not "Darkness" or "Dark Mira".
   */
  private startsWithOwnName(rest: string): boolean {
    for (const own of this.ownNamePatterns) {
      const match = own.exec(rest);
      if (match && !NAME_CHAR.test(rest.charAt(match[0].length))) return true;
    }
    return false;
  }
}

export function checkIdentityDeterministic(
  text: string,
  self: GuardSelf,
  directory: readonly GuardDirectoryEntry[],
): DeterministicVerdict {
  return new IdentityGuardPatterns(self, directory).check(text);
}
