/* 词典查询：音标 / 发音 / 词性 / 多义项中文释义 */

const CACHE_KEY = 'vn.dict.cache.v3';
const NOTFOUND_TTL = 10 * 60 * 1000;
const CACHE_TTL = 1000 * 60 * 60 * 24 * 30;
const MAX_SENSES = 4;

let cache = {};
try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { cache = {}; }

let cacheDirty = false;
setInterval(() => {
  if (!cacheDirty) return;
  cacheDirty = false;
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* 忽略 */ }
}, 5000);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 带超时的 fetch。
 * 之前词典请求没有超时：手机上 api.dictionaryapi.dev 一旦连不通，请求会一直挂着
 * （浏览器默认要等好几分钟才报错），后面的 AI 补全根本轮不到执行——表现就是「半天不出翻译」。
 */
async function fetchWithTimeout(url, timeoutMs, init = {}) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url, ctrl ? { ...init, signal: ctrl.signal } : init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Free Dictionary API —— 无需 Key，提供音标、音频、词性、英文释义、同义反义 */
export async function fetchDictionary(term, { force = false, timeoutMs = 9000, attempts = 2 } = {}) {
  const k = String(term).toLowerCase();
  const hit = cache[k];
  // 「没收录」只缓存 10 分钟：接口抽风时的失败结论不该长期粘住
  if (hit && !force) {
    const ttl = hit.data && hit.data.found === false ? NOTFOUND_TTL : CACHE_TTL;
    if (Date.now() - hit.at < ttl) return hit.data;
  }

  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(k)}`;
  let lastErr = null;
  // 这个免费接口偶尔会拒绝并发/被限流，失败时退避重试，避免单词直接留空
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetchWithTimeout(url, timeoutMs);
      if (res.status === 404) {
        const data = { found: false, reason: 'notfound' };
        cache[k] = { at: Date.now(), data };
        cacheDirty = true;
        return data;
      }
      if (!res.ok) throw new Error(`词典查询失败 (${res.status})`);
      const json = await res.json();
      const data = normalizeDictionary(json, term);
      cache[k] = { at: Date.now(), data };
      cacheDirty = true;
      return data;
    } catch (e) {
      lastErr = e;
      if (attempt < attempts - 1) await wait(600);
    }
  }
  throw lastErr || new Error('词典查询失败');
}

// 常见词性的排列（定义条数打平时用它兜底）
const POS_ORDER = [
  'noun', 'verb', 'adjective', 'adverb', 'pronoun', 'preposition',
  'conjunction', 'interjection', 'determiner', 'numeral', 'article', 'auxiliary verb',
];
// Wiktionary 里有大量「用法说明」并不是释义本身
const USAGE_NOTE = /^(preceded by|followed by|usually|often|chiefly|mainly|used |sometimes|esp\.? |especially |as |in the phrase|short for|alternative form of|alternative spelling of|plural of|past participle of|past tense of|present participle of|third-person singular|nonstandard spelling|misspelling|obsolete|archaic|initialism|abbreviation|see )/i;
// 「(heading) Emotionally negative.」这类只是分组标题，「(archaic) ...」是废弃义
const HEADER_OR_RARE = /^[(](heading|idiom|proverb|phrase|obsolete|archaic|rare|dialectal|nonstandard|slang|vulgar|dated|poetic|literary)[)]/i;
// 生僻义：字母名、人名、地名、罗马字转写等，对背单词没用还会挤掉常用义
const RARE_SENSE = [
  /(^| )the (letter|character)( |,)[^.]* (arabic|hebrew|cyrillic|greek|latin|armenian|georgian|devanagari|thai|script|alphabet)( |[.])/i,
  /(^| )(romanization|transliteration|transcription) of( |[.])/i,
  /(^| )(surname|given name|male given name|female given name|nickname|patronymic)( |[.])/i,
  /^(a |an )?(village|town|city|river|mountain|province|district|island|county|state|lake) (in|of|on)( |[.])/i,
  /^(a )?(genus|species|taxonomic)( |[.])/i,
];

// 有些字体缺 IPA 的 ɹ / ɡ 等字形，显示成怪字符；换成常见写法更稳
const PHONETIC_MAP = { 'ɹ': 'r', 'ɡ': 'g', 'ɴ': 'n', 'ʙ': 'b', 'ʀ': 'r', 'ɫ': 'l' };

function normalizePhonetic(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  return t.replace(/[ɹɡɴʙʀɫ]/g, (c) => PHONETIC_MAP[c] || c);
}

/** 过滤掉「To run.」这类自我指向、分组标题和生僻义，否则会顶掉真正的释义 */
function isUsefulDefinition(def, term) {
  const d = String(def || '').replace(/\s+/g, ' ').trim();
  if (d.length < 4) return false;
  if (USAGE_NOTE.test(d)) return false;
  if (HEADER_OR_RARE.test(d)) return false;
  const t0 = String(term || '').trim().toLowerCase();
  // 查的就是 letter / name 这类词本身时，不能把这些释义滤掉
  if (!['letter', 'character', 'name', 'surname', 'city', 'town', 'village', 'river', 'genus', 'species'].includes(t0)) {
    if (RARE_SENSE.some((re) => re.test(d))) return false;
  }
  const t = String(term || '').trim().toLowerCase();
  const bare = d.replace(/^to\s+/i, '').replace(/[.。]$/, '').trim().toLowerCase();
  if (!t) return true;
  if (bare === t) return false;
  if (bare === `${t} up` || bare === `${t} down`) return false;
  return true;
}

/** 把整句译文压成词典式的短释义 */
function toGloss(text, maxLen = 16) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[，。；、,.;:\s]+/, '').replace(/[。.！!]+$/, '').trim();
  const cut = t.split(/[，；;,]/).map((x) => x.trim()).filter(Boolean)[0];
  if (cut && cut.length >= 2) t = cut;
  return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t;
}

function normalizeDictionary(json, term) {
  const entries = Array.isArray(json) ? json : [];
  if (!entries.length) return { found: false, reason: 'notfound' };

  // 音标与音频可能分散在任意一个条目里，全部扫一遍（原来只读第一条，导致部分单词没有音标）。
  // 音标取出现次数最多的写法：同一个词常有 /ɹʊn/、/ɹʌn/ 多个方言变体，众数更可信。
  const textCount = new Map();
  let audio = '';
  for (const e of entries) {
    if (e.phonetic) textCount.set(e.phonetic, (textCount.get(e.phonetic) || 0) + 0.5);
    for (const p of e.phonetics || []) {
      if (p.text) textCount.set(p.text, (textCount.get(p.text) || 0) + 1);
      if (!audio && p.audio) audio = p.audio;
    }
  }
  let phonetic = '';
  let best = -1;
  for (const [text, n] of textCount) {
    if (n > best) { best = n; phonetic = text; }
  }

  const buckets = [];
  const byTag = new Map();
  for (const e of entries) {
    for (const m of e.meanings || []) {
      const tag = m.partOfSpeech || '';
      let bucket = byTag.get(tag);
      if (!bucket) {
        bucket = { tag, defs: [], synonyms: [], antonyms: [], weight: 0 };
        byTag.set(tag, bucket);
        buckets.push(bucket);
      }
      const all = m.definitions || [];
      bucket.weight += all.length;
      for (const d of all) {
        if (bucket.defs.length < 8 && d.definition && isUsefulDefinition(d.definition, term)) {
          bucket.defs.push({ definition: d.definition, example: d.example || '' });
        }
      }
      for (const s of m.synonyms || []) if (!bucket.synonyms.includes(s)) bucket.synonyms.push(s);
      for (const a of m.antonyms || []) if (!bucket.antonyms.includes(a)) bucket.antonyms.push(a);
    }
  }

  // 每个词性取一条代表释义作为「义项」，最多 4 条。
  // 排序按「该词性下的释义条数」降序：词典接口给的词性顺序不按常用度，
  // 直接切前几个会把罕用词性（如 happy 的 noun、big 的 verb）排到最前面。
  const usable = buckets
    .filter((b) => b.defs.length)
    .sort((a, b) => b.weight - a.weight
      || POS_ORDER.indexOf(a.tag) - POS_ORDER.indexOf(b.tag));
  const senses = usable.slice(0, MAX_SENSES).map((b) => ({
    pos: b.tag,
    def: b.defs[0]?.definition || '',
    example: b.defs[0]?.example || '',
    // 同一词性下的其它释义一并带上：只给第一条常常是最泛的泛指义，
    // 例如 bladder 的第一条是「可胀缩的囊状容器」，第二条才是「膀胱」
    alt: b.defs.slice(1, 4).map((d) => d.definition).filter(Boolean),
    zh: '',
  }));

  return { found: true, term: entries[0].word || term, phonetic: normalizePhonetic(phonetic), audio, pos: buckets, senses };
}

/** 只接受像中文的短释义，避免接口异常时把 JSON 之类的东西写进释义 */
export function sanitizeZh(text, maxLen = 60) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.length > maxLen) return '';
  if (t.startsWith('{') || t.startsWith('[')) return '';
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length;
  if (!cjk) return '';
  if (cjk / t.length < 0.3) return '';
  return t;
}

function trimZh(text, maxLen = 22) {
  const t = text.replace(/^[，。；、\s]+/, '').trim();
  return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t;
}

/** 中文翻译：优先用 AI，其次用免费的 MyMemory 接口兜底 */
export async function translateToChinese(term, context = '', aiClient = null) {
  if (aiClient) {
    try {
      const out = sanitizeZh(await aiClient.translateWord(term, context));
      if (out) return out;
    } catch (e) {
      console.warn('[translate] AI 翻译失败，回退免费接口', e);
    }
  }
  return myMemoryTranslate(term);
}

let rateLimitedAt = 0;

/** 测试用：给 MyMemory 请求留一个可替换的入口（生产环境始终走真实 fetch） */
async function mmGet(url) {
  const mock = globalThis.__vnMockMM;
  if (typeof mock === 'function') {
    try {
      const j = await mock(url);
      if (j) return j;
    } catch (e) { /* 落到真实请求 */ }
  }
  const res = await fetchWithTimeout(url, 6000);
  if (!res.ok) {
    // MyMemory 的免费额度按次计，短时间内请求太多会直接 429
    if (res.status === 429) rateLimitedAt = Date.now();
    return null;
  }
  return res.json();
}

/** 一分钟内碰到过 429 就认为还在限流中（批量重新获取时用来自动收手） */
export function wasRateLimited() {
  return Date.now() - rateLimitedAt < 60000;
}

async function myMemoryTranslate(text) {
  try {
    const json = await mmGet(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|zh-CN`
    );
    if (!json) return '';
    const t = String(json?.responseData?.translatedText || '').trim();
    if (!t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) return '';
    return sanitizeZh(t, 120);
  } catch {
    return '';
  }
}

/** MyMemory 会顺带给出一组同义译法，用来在没配 AI 时撑起「多个意思」 */
async function myMemoryGlosses(term) {
  const out = [];
  try {
    const json = await mmGet(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(term)}&langpair=en|zh-CN`
    );
    if (!json) return out;
    // 每个译法带 quality / 使用次数，用来把「常见」的排前面
    const scored = new Map();
    const push = (v, q = 0, u = 0) => {
      const z = sanitizeZh(v, 24);
      if (!z) return;
      const prev = scored.get(z);
      if (prev) {
        prev.q = Math.max(prev.q, q);
        prev.u = Math.max(prev.u, u);
      } else {
        scored.set(z, { zh: z, q, u });
      }
    };
    push(json?.responseData?.translatedText, 100, 1);
    for (const m of json?.matches || []) {
      push(m.translation, Number(m.quality) || 0, Number(m['usage-count']) || 0);
    }
    out.push(...Array.from(scored.values())
      .sort((a, b) => b.q - a.q || b.u - a.u)
      .slice(0, MAX_SENSES)
      .map((x) => x.zh));
  } catch { /* 忽略 */ }
  return out;
}

/**
 * 把英文释义翻译成中文义项。
 * 有 AI 时一次批量译完（更贴合词性与用法）；没有 AI 时用主译 + 释义句翻译兜底。
 */
export async function translateSenses(term, senses, aiClient = null) {
  const list = (senses || []).filter((s) => s && (s.def || s.pos));
  if (!list.length) return list;

  if (aiClient) {
    try {
      // AI 迟迟不回时不要一直等：6 秒后先用免费接口把中文顶上来
      const arr = await Promise.race([
        aiClient.translateSenses(term, list),
        wait(6000).then(() => null),
      ]);
      if (Array.isArray(arr)) {
        list.forEach((s, i) => {
          const z = sanitizeZh(arr[i] || '', 30);
          if (z) { s.zh = z; s.fromAI = true; }
        });
      }
    } catch (e) {
      console.warn('[enrich] AI 义项翻译失败，回退免费接口', e);
    }
  }

  // 没有 AI 时的免费回退：每个义项翻译它自己的英文释义，再压成短释义。
  // 不先用词条主译——MyMemory 的主译常常跑偏（run 会给出「得分」），
  // 按释义翻虽然啰嗦，但至少词性、语义都对得上。
  if (list.some((s) => !s.zh)) {
    // 每条释义都是一次翻译请求，MyMemory 免费额度按次算，所以只译前两条，
    // 剩下的义项在详情里保留英文原义（够用了，也省额度）
    for (let i = 0; i < list.length && i < 2; i++) {
      const s = list[i];
      if (s.zh || !s.def) continue;
      let sent = await myMemoryTranslate(s.def);
      if (!sent) {
        // 偶尔会空手而归（限速/抖动），隔一会儿再试一次
        await wait(400);
        sent = await myMemoryTranslate(s.def);
      }
      const z = sanitizeZh(sent, 60);
      if (z) s.zh = toGloss(z);
    }
  }

  // 仍然缺中文的义项：只对前两条再兜一次（不再额外消耗额度）
  for (let i = 0; i < list.length && i < 2; i++) {
    const s = list[i];
    if (!s.zh && s.def) {
      let sent = await myMemoryTranslate(s.def);
      if (!sent) { await wait(400); sent = await myMemoryTranslate(s.def); }
      const z = sanitizeZh(sent, 60);
      if (z) s.zh = toGloss(z);
    }
  }

  return list;
}

/**
 * 把 MyMemory 给的若干中文译法排成「常见在前」的一行。
 * 判断依据：某个译法能在词典义项的中文里找到，说明它是真实用法的意思，排前面；
 * 找不到的（多义词表里混进来的噪声，例如 run 的「得分」）往后放。
 */
/** 两个中文串的汉字重合度（0~1），用来判断词条译法与义项翻译是不是同一个意思 */
function charOverlap(a, b) {
  const clean = (t) => String(t || '').replace(/[^一-鿿]/g, '');
  const A = Array.from(new Set(clean(a)));
  if (!A.length) return 0;
  const bs = new Set(Array.from(clean(b)));
  let hit = 0;
  for (const c of A) if (bs.has(c)) hit++;
  return hit / A.length;
}

export function orderMeanings(glosses, senses) {
  const zh = (senses || []).map((s) => s.zh || '').filter(Boolean);
  const aligned = [];
  const rest = [];
  for (const g of glosses || []) {
    const g1 = String(g || '').trim();
    if (!g1) continue;
    // 义项翻译和词条译法很少字字相同（跑步 / 奔跑的动作），按汉字重合度过半就算对得上
    const hit = zh.some((z) => charOverlap(g1, z) >= 0.5);
    (hit ? aligned : rest).push(g1);
  }
  // 有对得上的就只保留这些（把 run 的「得分」这类噪声挡在外面）；
  // 一个都对不上说明这份词典数据没覆盖常用义，那就把译法原样留着
  return Array.from(new Set(aligned.length ? aligned : rest)).slice(0, 4);
}

// 整词缓存：音标+义项+常见中文意思。MyMemory 免费额度很小（超了直接 429），
// 没有这层缓存的话每次重新获取都要把整本词重翻一遍，额度几分钟就用光。
const ENRICH_KEY = 'vn.enrich.cache.v2';
let enrichCache = {};
try { enrichCache = JSON.parse(localStorage.getItem(ENRICH_KEY) || '{}'); } catch { enrichCache = {}; }
let enrichDirty = false;
setInterval(() => {
  if (!enrichDirty) return;
  enrichDirty = false;
  try { localStorage.setItem(ENRICH_KEY, JSON.stringify(enrichCache)); } catch { /* 忽略 */ }
}, 5000);

/** 组合：一次性取回一个单词的全部展示信息 */
export async function enrichTerm(term, { aiClient = null, useDictApi = true, force = false, glossPromise = null } = {}) {
  const ck = String(term || '').trim().toLowerCase();
  const hit = enrichCache[ck];
  if (!force && hit && Date.now() - hit.at < CACHE_TTL && hit.data
      && hit.data.enrichState !== 'failed' && hit.data.enrichState !== 'notfound') {
    return { ...hit.data, senses: (hit.data.senses || []).map((x) => ({ ...x })) };
  }

  let failed = false;
  // 词典请求：配了 AI 时不必死等它（它只是英文义项的来源），6 秒一次、不重试；
  // 没配 AI 时它是唯一来源，给足时间 —— 但两种情况都有上限，以前这里一点超时都没有。
  const dictPromise = (useDictApi
    ? fetchDictionary(term, aiClient ? { force, timeoutMs: 6000, attempts: 1 } : { force })
    : Promise.resolve(null)
  ).catch((e) => {
    console.warn('[dict]', e);
    failed = true;
    return null;
  });

  // 词典 2.5 秒还没回来，就让 AI 同时补一份：谁先到用谁，不再「等词典失败才调 AI」
  let filled = null;
  let aiFirst = false;
  if (aiClient) {
    filled = await Promise.race([
      dictPromise.then(() => null),
      wait(2500).then(() => aiClient.describeWord(term, '').catch(() => null)),
    ]);
    aiFirst = Boolean(filled);
  }
  const dictRes = await dictPromise;
  const dict = dictRes || { found: false, phonetic: '', audio: '', pos: [], senses: [] };

  let senses = Array.isArray(dict.senses) ? dict.senses : [];
  let phonetic = dict.phonetic || '';

  // 词典没收录 / 查不到音标时，用 AI 那份补
  if (aiClient && !filled && (!senses.length || !phonetic)) {
    filled = await aiClient.describeWord(term, phonetic).catch(() => null);
  }

  const aiSenses = filled && Array.isArray(filled.senses)
    ? filled.senses
        .map((s) => ({ pos: s.pos || '', def: s.def || '', zh: s.zh || '', example: '', fromAI: Boolean(s.zh) }))
        .filter((s) => s.zh || s.def)
    : [];

  if (filled) {
    if (!phonetic && filled.phonetic) phonetic = filled.phonetic;
    // AI 先回来的（词典慢或超时）直接用它这套带中文的义项，省掉再一次翻译请求；
    // 词典先回来时仍以词典义项为准，只让 AI 把中文补上。
    if (aiSenses.length && (aiFirst || !senses.length)) senses = aiSenses;
  }

  // 只有缺中文的义项才需要翻译
  if (senses.length && senses.some((s) => !s.zh)) {
    senses = await translateSenses(term, senses, aiClient);
  }

  // AI 只给了义项、没给词性列表时，用义项本身撑起 pos，免得被一直当成「缺词性」
  let pos = dict.pos || [];
  if (!pos.length && senses.length) {
    pos = senses.filter((s) => s.pos).map((s) => ({
      tag: s.pos, defs: s.def ? [{ definition: s.def }] : [], synonyms: [], antonyms: [],
    }));
  }

  // 「常见意思」这一行：优先用整词译法（bladder → 膀胱），它才是这个词本身的意思；
  // 拿不到再用 AI 的义项中文，最后才用 MyMemory。
  let meaningZh = '';
  let wordGloss = '';
  if (aiClient) {
    try {
      const raw = await Promise.race([
        glossPromise || aiClient.translateWord(term).catch(() => ''),
        wait(5000).then(() => ''),
      ]);
      wordGloss = sanitizeZh(raw, 40);
    } catch (e) { wordGloss = ''; }
  }
  if (wordGloss) {
    meaningZh = wordGloss;
  } else if (senses.some((s) => s.fromAI && s.zh)) {
    meaningZh = senses.map((s) => s.zh).filter(Boolean).slice(0, 3).join('；');
  } else {
    let glosses = [];
    try { glosses = await myMemoryGlosses(term); } catch (e) { glosses = []; }
    meaningZh = orderMeanings(glosses, senses).join('；');
    if (!meaningZh) meaningZh = senses.map((s) => s.zh).filter(Boolean).slice(0, 3).join('；');
  }

  const result = {
    phonetic,
    audio: dict.audio || '',
    pos,
    senses,
    meaningZh,
    enrichState: failed ? 'failed' : senses.length ? 'done' : dict.found ? 'partial' : 'notfound',
  };
  if (ck && result.enrichState !== 'failed') {
    enrichCache[ck] = { at: Date.now(), data: result };
    enrichDirty = true;
  }
  return result;
}

/** 判断一条单词记录是否还缺东西（用于「补全释义」按钮） */
export function missingInfo(word) {
  if (!word) return ['missing'];
  const gaps = [];
  const hasSense = (Array.isArray(word.senses) && word.senses.length) || word.meaningZh;
  if (!word.phonetic) gaps.push('phonetic');
  if (!hasSense) gaps.push('senses');
  if (!Array.isArray(word.pos) || !word.pos.length) gaps.push('pos');
  return gaps;
}

/** 浏览器内置语音合成 */
export function speak(term, rate = 0.9) {
  if (!('speechSynthesis' in window)) return false;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(term);
    u.lang = 'en-US';
    u.rate = rate;
    const voices = window.speechSynthesis.getVoices();
    const v = voices.find((x) => /en[-_]US/i.test(x.lang) && /female|Samantha|Zira|Google US/i.test(x.name))
      || voices.find((x) => /^en/i.test(x.lang));
    if (v) u.voice = v;
    window.speechSynthesis.speak(u);
    return true;
  } catch {
    return false;
  }
}

/* ==================== 发音 ====================
 * 在线音频优先（有道发音稳定、延迟低），失败再回退浏览器语音合成。
 * 词典自带的 audio 字段（dictionaryapi.dev 的 CDN）经常 502，因此排在后面。
 */

const YOUDAO_VOICE = 'https://dict.youdao.com/dictvoice?audio=';

/** 候选音频地址，按可靠性排序 */
export function audioCandidates(term, extra) {
  const t = String(term || '').trim();
  if (!t) return [];
  const q = encodeURIComponent(t);
  const list = [
    `${YOUDAO_VOICE}${q}&type=2`, // 美音
    `${YOUDAO_VOICE}${q}&type=1`, // 英音
    extra || '',
  ];
  return Array.from(new Set(list.filter(Boolean)));
}

/** 尝试播放一个音频地址，成功开始/可播放即 resolve(true) */
function tryPlay(url, timeout = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const a = new Audio();
      a.preload = 'auto';
      const ok = () => done(true);
      // 只要音频能解码即视为可用（播放权限由触发点击的手势保证）
      a.addEventListener('loadeddata', ok, { once: true });
      a.addEventListener('canplay', ok, { once: true });
      a.addEventListener('playing', ok, { once: true });
      a.addEventListener('error', () => done(false), { once: true });
      setTimeout(() => done(false), timeout);
      a.src = url;
      const p = a.play();
      // 播放权限由用户点击的手势保证；这里只关心音频能否取到并解码
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      done(false);
    }
  });
}

/**
 * 播放单词发音：有道音频 → 词典音频 → 浏览器语音合成。
 * 返回 'audio' | 'tts' | 'none'，便于界面给出提示。
 */
export async function pronounce(term, { audio = '', rate = 0.9 } = {}) {
  const urls = audioCandidates(term, audio);
  for (const url of urls) {
    // 有道对不存在的词也会返回一小段音频，这里仅按能否播放判断
    // eslint-disable-next-line no-await-in-loop
    if (await tryPlay(url)) return 'audio';
  }
  return speak(term, rate) ? 'tts' : 'none';
}

export function playAudio(url) {
  if (!url) return false;
  try {
    const a = new Audio(url);
    a.play().catch(() => {});
    return true;
  } catch { return false; }
}
