import { parseCount, parseSize } from './normalize.js';

/**
 * Word-level matching between a shopping query and product names, shared by
 * the search filter and the basket's choice of product.
 */

// Store abbreviations and synonyms, written out so they match the query's words.
const EXPANSIONS = [
  [/לל"?ג/gu, 'ללא גלוטן'],
  [/ללת"?ס/gu, 'ללא תוספת סוכר'],
  [/לל"?ס/gu, 'ללא סוכר'],
  [/(^|[\s(])נטול(?:ת|י|ות)?(?=\s)/gu, '$1ללא'],
];
// Sizes and units say how much, not what the product is ("ליטר" matched kettles for "מים 1.5 ליטר").
const UNIT_WORDS = new Set(['ליטר', 'ליט', 'לי', 'מל', 'גרם', 'גר', 'קילו', 'קג', 'יח', 'יחי', 'יחידה', 'יחידות', 'ml', 'kg', 'gr']);
// Packaging says how a product is sold, not what it is: "מארז" made lettuce and pitas a match for "מארז ענבים".
const PACKAGING_WORDS = new Set(['מארז', 'מארזי', 'ארוז', 'ארוזה', 'ארוזים', 'ארוזות', 'אריזה', 'אריזת', 'שקית', 'שקיות', 'מגש', 'מגשית', 'רשת', 'סלסלה', 'סלסלת', 'קופסה', 'קופסת']);
const isPackaging = (w) => PACKAGING_WORDS.has(w) || PACKAGING_WORDS.has(w.replace(HEBREW_PREFIX, ''));
const GRADE = /^(xs|s|m|l|xl|xxl)$/i;
const HEBREW_PREFIX = /^[והבלמשכ](?=[֐-׿]{3})/u;

/**
 * Words that make a product a variant of what was asked for, or something made
 * from it. A product carrying one the query does not is a worse match: Diet or
 * lemon Zero for "קוקה קולה", Omega-3 for "ביצים", milk chocolate for "חלב".
 */
const VARIANT_WORDS = new Set([
  'זירו', 'דיאט', 'דייט', 'לייט', 'לימון', 'בטעם', 'תות', 'וניל', 'שוקו', 'שוקולד', 'אפרסק', 'מנגו', 'קפה',
  'אומגה', 'אורגני', 'אורגנית', 'מלא', 'מלאה', 'חום', 'מופחת', 'מופחתת', 'דל', 'דלת',
  'קפוא', 'קפואה', 'קפואים', 'קפואות', 'מוקפא', 'מוקפאת', 'מוקפאים', 'מוקפאות', 'מעושן', 'מעושנת', 'מתובל', 'מתובלת', 'טחון', 'טחונה',
  'מיובש', 'מיובשים', 'קלוי', 'קלויים', 'מרוסקות', 'מרוסק', 'חתוכות', 'רסק', 'שרי', 'מיני', 'מלח',
  'ממרח', 'רוטב', 'קמח', 'מעדן', 'מיץ', 'נקטר', 'תרכיז', 'משקה', 'פירורי', 'פרורי', 'מרק', 'מחית', 'פסטלים', 'בורקס', 'מילוי',
  // Other kinds of product named after what they are used with: lighter fluid for "פחמים", a robot for "מנקה חלונות".
  'מדליק', 'מנגל', 'גריל', 'כיסוי', 'נטען', 'חשמלי', 'מכשיר', 'רובוט', 'תמצית', 'קורנישונים', 'מסבחה', 'יפס',
  // Tools sold under the name of what they clean: a double-sided magnetic gadget for "מנקה חלונות".
  // Snack and treat editions: birthday, sweet and mixed Bamba are not plain Bamba.
  'הולדת', 'מתוקה', 'מתוק', 'מיקס', 'ביסלי', 'בסלי', 'מאנצ',
  // Moist wipes are not toilet paper, a concentrate is not the regular liquid, and flavoured tea is not plain tea.
  'לח', 'לחה', 'לחים', 'לחות', 'מרוכז', 'מרוכזת', 'מרוכזים',
  'אוכמניות', 'נענע', 'יסמין', 'לימונית', 'לואיזה', 'קמומיל', 'מליסה', 'ארל', 'גריי', 'ברגמוט',
  'מגב', 'מגבון', 'מגבונים', 'כפול', 'צדדי', 'מגנטי', 'ספוג', 'ספוגים', 'מברשת', 'מתקן', 'עוגיות', 'קרקרים', 'צ\'יפס',
  'חומץ', 'חמוץ', 'חמוצים', 'כבוש', 'כבושים', 'קוביות', 'מיובשות', 'פולפה', 'משומר', 'משומרות', 'שימורים',
  'סושי', 'ריזוטו', 'סטיקי',
  // A container sold with the product, at a container's price: "סוכר לבן בצנצנת" is ₪12.9 where the plain kilo is ₪3.3.
  'צנצנת',
  // Added flavours, which turn a plain product into a variant: "לחם מחמצת עגבניות" is tomato bread.
  'עגבניות', 'זיתים', 'שום', 'בצל', 'צימוקים', 'אגוזים', 'תמרים', 'קינמון', 'זעתר', 'פטריות',
]);
// These words denote a sugar variety in sugar searches and can be part of names in other categories.
const SUGAR_VARIANTS = new Set(['גולדן', 'דמררה', 'גולמי']);

// The form a product comes in. A query naming one ("סנו ג'אוול מרסס") is not met by another form (plain bleach,
// a toilet block for "גל ניקוי אסלה"); each group holds the spellings of one form.
const FORM_GROUPS = [
  ['מרסס', 'ספריי', 'ספרי', 'תרסיס'],
  ['גל', 'ג׳ל'],
  ['טבליות', 'טבלית', 'טבלייה', 'טבליה'],
  ['קפסולות', 'קפסולה'],
  ['אבקה', 'אבקת'],
];
const formGroupOf = (w) => FORM_GROUPS.find((g) => g.includes(w) || g.includes(bareOf(w)));

const MULTIPACK_WORDS = new Set(['שישייה', 'שישיה', 'שישיית', 'רביעייה', 'רביעיה', 'מארז', 'זוג', 'פחיות']);
const MULTIPACK_RE = /\d+\s*[*xX×]\s*\d/u;
// The word itself or, failing that, the word behind a one-letter prefix: "לימון" is not "ל" + "ימון".
const inSet = (set, w) => set.has(w) || set.has(bareOf(w));

const expand = (text) => EXPANSIONS.reduce((t, [re, to]) => t.replace(re, to), ` ${String(text ?? '')} `);

/** A typed query without emoji and exclamation or question marks, which no product name has: "🥛 חלב!!!" → "חלב". */
export function cleanQuery(text) {
  return String(text ?? '').replace(/(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{200D}|[!?¡¿…])+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Lower-cased words of a text, with store abbreviations expanded and punctuation removed. */
export function wordsOf(text) {
  return expand(text)
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}%]+/gu, ' ')
    // Stores glue sizes to words ("קוביות485", "1ליטר").
    .replace(/([\u0590-\u05FF])(?=\d)|(\d)(?=[\u0590-\u05FF])/gu, '$1$2 ')
    .split(/\s+/).filter((w) => w.length >= 2 || /\d/.test(w));
}

/** A Hebrew plural's stem: בננות → בננ, תפוחים → תפוח. Short words are left alone. */
export function stemOf(word) {
  return /^[֐-׿]{3,}(ות|ים)$/u.test(word) ? word.slice(0, -2) : null;
}

const bareOf = (w) => w.replace(HEBREW_PREFIX, '');

/** A plural in construct state without its ending: תפוחי (אדמה) → תפוח, חיתולי → חיתול, so "תפוח אדמה" matches "תפוחי אדמה". */
function constructOf(word) {
  return /^[\u0590-\u05FF]{4,}י$/u.test(word) ? word.slice(0, -1) : null;
}

// Query words that make a variant word part of the request: plant milks are sold as "משקה" (a drink).
const IMPLIES = { חלב: ['משקה'] };
// Query words with another form in product names: "דייסה" is usually listed as "דייסת".
const SYNONYMS = { מנקה: ['ניקוי'], מנקים: ['ניקוי'], דייסה: ['דייסת'], דייסת: ['דייסה'] };
const PORRIDGE = new Set(['דייסה', 'דייסת']);
const INFANT = new Set(['תינוק', 'תינוקות']);
const INFANT_CEREAL_BRANDS = ['מטרנה', 'materna'];

const TORTILLA = new Set(['טורטיה', 'טורטייה', 'טורטיות', 'tortilla', 'tortillas']);
const CORN = new Set(['תירס', 'corn', 'maize']);
const CHICKPEA = new Set(['חומוס', 'chickpea', 'chickpeas']);
const WHOLE_GRAINS = new Set(['גרגרי', 'גרגירי', 'גרגרים', 'גרגירים', 'גרעיני', 'גרעינים']);
const CANNED = new Set(['משומר', 'משומרת', 'משומרים', 'משומרות', 'שימורים', 'שימורי', 'פחית', 'canned', 'tinned']);
// Prinir identifies this GTIN as whole chickpeas in brine. The retailer's title omits the form.
// https://www.prinir.net/product/חומוס-גרגירים/
const CANNED_CHICKPEA_GTINS = new Set(['7290016087772']);
const FETA = new Set(['פטה', 'פטא', 'feta']);
const CHEESE = new Set(['גבינה', 'גבינת', 'cheese']);
const CURRY = new Set(['קארי', 'קרי', 'curry']);
const PASTE = new Set(['משחה', 'משחת', 'מחית', 'paste']);
const GREEN = new Set(['ירוק', 'ירוקה', 'green']);
const SNACK = new Set(['חטיף', 'חטיפי', 'חטיפים', 'ציפס', 'נאצוס', 'nachos', 'chips']);
const PREPARED = new Set(['מטבל', 'טבילה', 'ממרח', 'סלט', 'dip', 'spread', 'salad']);
const NOT_CANNED = new Set(['יבש', 'יבשה', 'יבשים', 'יבשות', 'מיובש', 'מיובשים', 'קפוא', 'קפואים', 'קמח', 'קלוי', 'קלויים', 'dry', 'dried', 'flour', 'frozen']);
const OTHER_CHEESE = new Set(['חלומי', 'הלומי', 'halloumi']);
const SAUCE = new Set(['רוטב', 'רטבי', 'sauce']);
const formWords = text => wordsOf(String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '')
  .replace(/(?<=[\u05D0-\u05EA])['’׳](?=[\u05D0-\u05EA])/gu, ''));
const mentions = (words, markers) => words.some(word => inSet(markers, word));
const inBrine = words => words.includes('מלח') && (words.includes('במי') || words.includes('מי'));

/**
 * Explicit ingredient forms must survive store fallbacks and barcode ranking.
 * Catalog names and verified GTINs identify the ingredient more precisely than shared words.
 */
export function ingredientFilter(query) {
  const asked = formWords(query);
  const head = asked.find(word => !isPackaging(word)) ?? '';
  if (inSet(TORTILLA, head) && !mentions(asked, SNACK)) {
    const corn = mentions(asked, CORN);
    return ({ name }) => {
      const words = formWords(name);
      return mentions(words, TORTILLA) && !mentions(words, SNACK) && (!corn || mentions(words, CORN));
    };
  }
  if ((inSet(CHICKPEA, head) || inSet(WHOLE_GRAINS, head) || inSet(CANNED, head)) && mentions(asked, CHICKPEA) &&
      (mentions(asked, CANNED) || inBrine(asked)) && !mentions(asked, PREPARED)) {
    return ({ name, barcode, barcodeInferred }) => {
      const words = formWords(name);
      const verifiedForm = !barcodeInferred && CANNED_CHICKPEA_GTINS.has(barcode);
      return mentions(words, CHICKPEA) && (verifiedForm || mentions(words, CANNED) || inBrine(words)) &&
        !mentions(words, PREPARED) && !mentions(words, NOT_CANNED);
    };
  }
  if ((inSet(FETA, head) || inSet(CHEESE, head)) && mentions(asked, FETA) &&
      !mentions(asked, PREPARED) && !mentions(asked, OTHER_CHEESE)) {
    return ({ name }) => {
      const words = formWords(name);
      return mentions(words, FETA) && !mentions(words, PREPARED) && !mentions(words, OTHER_CHEESE);
    };
  }
  if ((inSet(CURRY, head) || inSet(PASTE, head)) && mentions(asked, CURRY) &&
      mentions(asked, PASTE) && !mentions(asked, SAUCE)) {
    const green = mentions(asked, GREEN);
    return ({ name }) => {
      const words = formWords(name);
      return mentions(words, CURRY) && mentions(words, PASTE) && !mentions(words, SAUCE) && (!green || mentions(words, GREEN));
    };
  }
  return null;
}

export function isBabyPorridgeQuery(query) {
  const [head, ...rest] = wordsOf(query);
  return PORRIDGE.has(head) && rest.some((word) => INFANT.has(bareOf(word)));
}

export function isBabyPorridge(item) {
  const name = wordsOf(item.name);
  return name.slice(0, 2).some((word) => PORRIDGE.has(word)) &&
    [...name, ...wordsOf(item.brand)].some((word) => INFANT.has(bareOf(word)) || INFANT_CEREAL_BRANDS.includes(word));
}

/**
 * The words of a query that say what the product is, each with the forms it
 * may take in a product name. Numbers, sizes, units and grades are left out.
 */
export function queryTerms(query) {
  const babyPorridge = isBabyPorridgeQuery(query);
  return wordsOf(query)
    .filter((w) => !/\d/.test(w) && !UNIT_WORDS.has(w) && !GRADE.test(w) && !isPackaging(w))
    .map((w) => {
      const bare = bareOf(w);
      const audience = babyPorridge && INFANT.has(bare) ? INFANT_CEREAL_BRANDS : [];
      // A leading ב/ה/ו may be a prefix ("בחלב") or part of the word ("בננות"), so both readings count.
      return { word: w, forms: [...new Set([w, bare, stemOf(w), stemOf(bare), constructOf(w), constructOf(bare), ...(SYNONYMS[w] ?? SYNONYMS[bare] ?? []), ...audience].filter(Boolean))] };
    });
}

/** The query without its packaging words, or null when it has none: "בצל אדום ארוז" → "בצל אדום". */
export function withoutPackaging(query) {
  const words = String(query).split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !isPackaging(w.replace(/["'״׳]/g, '')));
  return kept.length && kept.length < words.length ? kept.join(' ') : null;
}

/** Whether a name word is a form of a query term: the word itself, an inflection of it, or it behind a one-letter prefix. */
export function wordMatches(term, word) {
  const bare = bareOf(word);
  return term.forms.some((f) => word.startsWith(f) || bare.startsWith(f));
}

const nameWordsOf = (item) => wordsOf(`${item.name ?? ''} ${item.brand ?? ''}`);

// Adjectives that describe a product without saying what it is: "שחור" alone made black grapes a match for black tea.
const WEAK_WORDS = new Set(['שחור', 'שחורה', 'שחורים', 'שחורות', 'לבן', 'לבנה', 'לבנים', 'לבנות', 'אדום', 'אדומה', 'אדומים', 'אדומות',
  'ירוק', 'ירוקה', 'ירוקים', 'ירוקות', 'צהוב', 'צהובה', 'צהובים', 'גדול', 'גדולה', 'גדולים', 'גדולות', 'קטן', 'קטנה', 'קטנים', 'קטנות',
  'טרי', 'טריה', 'טרייה', 'טריים', 'טריות', 'קלאסי', 'קלאסית', 'רגיל', 'רגילה', 'רגילים', 'רגילות', 'מתוק', 'מתוקה', 'חריף', 'חריפה']);

/**
 * Whether a product is about the query: it matches a query word that names a
 * thing, or two query words. A shared adjective alone is not enough
 * ("ענבים שחורים" for "תה שחור").
 */
export function isAbout(item, terms) {
  const strong = strongTerms(terms);
  if (!strong.length) return matchedTerms(item, terms) > 0;
  // A longer query names a specific product: half its naming words must be there ("סוכר גולדן" is not "תה שחור גולדן צילוני").
  return matchedTerms(item, strong) >= Math.max(1, Math.ceil(strong.length / 2));
}

/** The query terms that name a thing rather than describe it. */
export function strongTerms(terms) {
  return terms.filter((t) => !WEAK_WORDS.has(t.word) && !WEAK_WORDS.has(bareOf(t.word)));
}

/** How many of the query's terms a product's name and brand contain. */
export function matchedTerms(item, terms) {
  const words = nameWordsOf(item);
  return terms.filter((t) => words.some((w) => wordMatches(t, w))).length;
}

/**
 * How well a product fits a query: the number of query terms it has, whether
 * the query's first term (usually the kind of product) is among the first two
 * words of its name, and the variant and multipack words it has that the query
 * does not ask for (`unrequested`).
 */
export function scoreOf(item, terms, query) {
  const words = wordsOf(item.name ?? '').filter((w) => !isPackaging(w));
  const queryWords = wordsOf(query);
  const asked = new Set([...queryWords, ...queryWords.map(bareOf), ...queryWords.flatMap((w) => IMPLIES[bareOf(w)] ?? [])]);
  if (mentions(queryWords, CURRY) && mentions(queryWords, PASTE)) {
    for (const word of PASTE) asked.add(word);
  }
  if (mentions(queryWords, CHICKPEA) && (mentions(queryWords, CANNED) || inBrine(queryWords))) {
    for (const word of CANNED) asked.add(word);
    if (inBrine(words)) asked.add('מלח');
  }
  const head = terms.length > 0 && words.slice(0, 2).some((w) => wordMatches(terms[0], w));
  const sugarQuery = terms[0]?.forms.includes('סוכר');
  const unrequested = words.filter((w) =>
    (inSet(VARIANT_WORDS, w) || (sugarQuery && inSet(SUGAR_VARIANTS, w))) && !asked.has(w) && !asked.has(bareOf(w)));
  const asksForPack = queryWords.some((w) => inSet(MULTIPACK_WORDS, w)) || MULTIPACK_RE.test(String(query)) ||
    parseCount(query) > 1 || parseSize(query)?.pack > 1;
  if (!asksForPack) {
    const pack = item.packCount > 1
      ? `${item.packCount}×${item.itemSize}`
      : words.find((w) => inSet(MULTIPACK_WORDS, w)) ?? (MULTIPACK_RE.test(item.name ?? '') ? 'multipack' : null);
    if (pack) unrequested.push(pack);
  }
  const forms = [...new Set(queryWords.map(formGroupOf).filter(Boolean))];
  const lacks = forms.filter((g) => !words.some((w) => formGroupOf(w) === g)).map((g) => queryWords.find((w) => formGroupOf(w) === g));
  return { matched: matchedTerms(item, terms), head, penalty: unrequested.length + lacks.length, unrequested: [...new Set(unrequested)], lacks };
}

/**
 * The candidates that best fit the query, in the stores' own order. A product
 * whose name does not start with the requested kind of product needs at least
 * two query words to stay ("שריר עגל בננה" is veal, not bananas). Of the rest,
 * only those matching the most query words, then those with the fewest
 * unrequested variants, then those naming the product first are kept. When even
 * those carry an unrequested variant (only Diet Coke is sold), each is marked
 * with `unrequested` so it is not passed off as what was asked for, and one
 * missing the form the query names (a spray, a gel) with `lacks`.
 */
export function bestCandidates(list, query) {
  const terms = queryTerms(query);
  if (!terms.length || !/[֐-׿]/u.test(query)) return list;
  const ingredient = ingredientFilter(query);
  const eligible = ingredient ? list.filter(ingredient) : list;
  const scored = eligible
    .map((item) => [item, scoreOf(item, terms, query)])
    .filter(([, s]) => ingredient || s.head || s.matched >= 2);
  if (!scored.length) return [];
  const better = (a, b) => b.matched - a.matched || a.penalty - b.penalty || Number(b.head) - Number(a.head);
  const best = scored.reduce((top, [, s]) => (better(s, top) < 0 ? s : top), scored[0][1]);
  return scored.filter(([, s]) => better(s, best) === 0).map(([item, s]) => ({
    ...item,
    ...(s.unrequested.length ? { unrequested: s.unrequested } : {}),
    ...(s.lacks.length ? { lacks: s.lacks } : {}),
  }));
}
