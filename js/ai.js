/* AI 能力：智能分类 / 中文释义 / 词团关系生成（兼容 DeepSeek、OpenAI 及任何 OpenAI 格式接口） */

import { getSettings } from './store.js';
import { normalizeTerm } from './util.js';

export const PROVIDERS = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  moonshot: { label: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  custom: { label: '自定义', baseUrl: '', model: '' },
};

export function hasAI() {
  const s = getSettings();
  return Boolean(s.aiKey && s.aiBaseUrl && s.aiModel);
}

function endpoint() {
  const s = getSettings();
  const base = String(s.aiBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('尚未配置 AI 接口地址');
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

// 熔断：AI 刚失败过（Key 无效 / 网络不通 / 一直超时）时，60 秒内不再重试。
// 否则一次录入多个单词会每个词都去等一遍超时，用户的感受就是「半天不出翻译」。
const FAIL_COOLDOWN = 60000;
let lastFailAt = 0;
let lastFailMsg = '';

export function aiCoolingDown() {
  return Date.now() - lastFailAt < FAIL_COOLDOWN;
}

function guard() {
  if (aiCoolingDown()) {
    throw new Error(`AI 刚才调用失败（${lastFailMsg || '未知原因'}），${Math.ceil((FAIL_COOLDOWN - (Date.now() - lastFailAt)) / 1000)} 秒后自动重试`);
  }
}

async function chatOnce(messages, { temperature = 0.3, maxTokens = 900, timeout = 45000 } = {}, useJson = false) {
  const s = getSettings();
  if (!s.aiKey) throw new Error('尚未配置 AI Key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(endpoint(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.aiKey}`,
      },
      body: JSON.stringify({
        model: s.aiModel,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...(useJson ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      lastFailAt = Date.now();
      lastFailMsg = `接口返回 ${res.status}`;
      const err = new Error(`AI 接口返回 ${res.status}${body ? '：' + body.slice(0, 200) : ''}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    // DeepSeek 的 JSON 模式在无法产出 JSON 时会把内容整段替换成空格，
    // 看起来是「有返回」，实际是空的 —— 这种也要当成失败，好退回普通模式重试
    if (!content || !String(content).trim()) throw new Error('AI 返回空内容');
    lastFailAt = 0;
    lastFailMsg = '';
    return content;
  } catch (e) {
    if (!lastFailAt) { lastFailAt = Date.now(); lastFailMsg = e && e.name === 'AbortError' ? '超时' : (e && e.status ? `接口返回 ${e.status}` : '网络或格式异常'); }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function chat(messages, opts = {}) {
  const { json = false } = opts;
  if (!json) return chatOnce(messages, opts, false);
  try {
    return await chatOnce(messages, opts, true);
  } catch (e) {
    // JSON 模式失败的两种常见情况：DeepSeek 把内容替换成空格；
    // 或某些兼容/中转接口不认识 response_format 直接 400。
    // 两种都退回普通模式再试一次，格式交给 parseJSON 兜（它本来就能剥 ```json 和多余文字）。
    console.warn('[ai] JSON 模式失败，改用普通模式重试：', String((e && e.message) || e).slice(0, 120));
    lastFailAt = 0;
    lastFailMsg = '';
    return chatOnce(messages, opts, false);
  }
}

/** 从可能带 ```json 包裹的回复中解析 JSON */
export function parseJSON(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.search(/[[{]/);
  if (start > 0) s = s.slice(start);
  const endArr = s.lastIndexOf(']');
  const endObj = s.lastIndexOf('}');
  const end = Math.max(endArr, endObj);
  if (end >= 0) s = s.slice(0, end + 1);
  try { return JSON.parse(s); } catch { return null; }
}

/* ---------------- 具体能力 ---------------- */

/** 需求 3：AI 智能分类 —— 判断一个单词应该归入哪些单词本 */
export async function classifyWord(term, books) {
  if (!books.length) return [];
  const list = books.map((b, i) => `${i}. ${b.name}`).join('\n');
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是一个英语词汇归类助手。根据单词的语义、词性、难度和使用场景，判断它应该被放进哪几个单词本。' +
          '只输出 JSON，格式为 {"books":[索引数字,...]}，可多选；若都不合适返回 {"books":[]}。不要输出任何解释。',
      },
      {
        role: 'user',
        content: `单词：${normalizeTerm(term)}\n\n候选单词本：\n${list}\n\n请给出归类结果。`,
      },
    ],
    { json: true, temperature: 0.1, maxTokens: 200 }
  );
  const parsed = parseJSON(raw);
  const idx = Array.isArray(parsed?.books) ? parsed.books : [];
  return idx
    .map((i) => books[Number(i)])
    .filter(Boolean)
    .map((b) => b.id);
}

/** 需求 4：中文释义（含词性精简版） */
export async function translateWord(term, context = '', pos = []) {
  guard();
  const posHint = pos.length
    ? pos.slice(0, 3).map((p) => `${p.tag}: ${p.defs?.[0]?.definition || ''}`).join('\n')
    : context;
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是英汉词典编纂助手。给出该英语单词在当代英语中最常用的中文释义。' +
          '要求：简洁、地道的词典式表达；多个义项用「；」分隔；不超过 40 个汉字；' +
          '不要音标、不要英文、不要词性标注、不要引号、不要解释。只输出释义本身。',
      },
      {
        role: 'user',
        content: `单词：${normalizeTerm(term)}${posHint ? `\n英文释义参考：\n${posHint}` : ''}`,
      },
    ],
    { temperature: 0.2, maxTokens: 200, timeout: 12000 }
  );
  return String(raw || '').trim().replace(/^["「『]|["」』]$/g, '').trim();
}

/** 需求 6.2：为一批单词生成语义关系，用于词团/词云 */
export async function buildRelations(words) {
  const list = words.map((w, i) => `${i}. ${w.term}${w.meaningZh ? `（${w.meaningZh}）` : ''}`).join('\n');
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是英语词汇关系分析器。分析给定单词两两之间的关系，只输出 JSON：' +
          '{"links":[{"a":索引,"b":索引,"type":"variant|synonym|antonym|lookalike"}]}。' +
          'variant=同一词根/词形的不同变化（如 run/running/ran）；synonym=同义或近义；' +
          'antonym=反义；lookalike=拼写相近容易混淆。' +
          '只输出确有把握的关系，宁少勿滥；每个单词最多连 4 条边；不要输出解释。',
      },
      { role: 'user', content: `单词列表：\n${list}` },
    ],
    { json: true, temperature: 0.2, maxTokens: 1600, timeout: 90000 }
  );
  const parsed = parseJSON(raw);
  const links = Array.isArray(parsed?.links) ? parsed.links : [];
  const valid = ['variant', 'synonym', 'antonym', 'lookalike'];
  return links
    .map((l) => ({
      a: words[Number(l.a)]?.id,
      b: words[Number(l.b)]?.id,
      type: valid.includes(l.type) ? l.type : 'custom',
    }))
    .filter((l) => l.a && l.b && l.a !== l.b);
}

/** 把每个义项译成中文（一次批量，保持词性对应） */
export async function translateSenses(term, senses) {
  guard();
  const list = senses.slice(0, 4);
  if (!list.length) return [];
  const lines = list
    .map((s, i) => {
      const alts = (Array.isArray(s.alt) ? s.alt : []).slice(0, 3).map((d) => `   - ${d}`).join('\n');
      return `${i}. [${s.pos || '?'}] ${s.def || ''}${alts ? '\n' + alts : ''}`;
    })
    .join('\n');
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是英汉词典编纂助手。给定一个英语单词、它在该词性下的若干英文释义（同一词性可能给出多条，' +
          '后面几条往往是更具体的义），请写出**这个词在该词性下的中文说法**——' +
          '也就是中文词典里这个词性下会印的中文译法，而不是把英文释义逐句翻成中文。' +
          '要综合同一词性下的所有释义，挑其中最常用、最具体的那个义。' +
          '例如：bladder 名词下给「A flexible sac…（可胀缩的囊状容器）」和「Specifically, the urinary bladder」，' +
          '应写「膀胱」，不能只写「囊」或「可胀缩的囊状容器」；动词下「To swell out like a bladder」应写「膨胀」；' +
          'run 动词下「To move quickly on foot」应写「跑、奔跑」。' +
          '要求：按输入顺序一一对应；每条 2~10 个汉字，最多两个近义说法，用「、」连接；' +
          '解剖、医学、化学、法律等领域的词优先给该领域的标准译名；' +
          '不要音标、不要英文、不要词性标注、不要引号、不要序号、不要解释。' +
          '只输出 JSON：{"zh":["第一条","第二条",...]}',
      },
      {
        role: 'user',
        content: `单词：${normalizeTerm(term)}\n义项：\n${lines}`,
      },
    ],
    { json: true, temperature: 0.1, maxTokens: 400, timeout: 12000 }
  );
  const parsed = parseJSON(raw);
  return Array.isArray(parsed?.zh) ? parsed.zh.map((s) => String(s || '').trim()) : [];
}

/** 词典查不到时，让 AI 补齐音标与义项 */
export async function describeWord(term) {
  guard();
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是权威英汉词典。为给定单词给出音标与常用义项。' +
          '其中 zh 写的是「这个词在该义项下的中文说法」（如 bladder 写「膀胱」，不是「可胀缩的囊状容器」），' +
          '不是英文释义的逐句翻译。' +
          '只输出 JSON：' +
          '{"phonetic":"/国际音标/","senses":[{"pos":"noun|verb|adjective|adverb|...","def":"简短英文释义","zh":"该义项的中文说法，2~10 个汉字"}]}。' +
          '最多 4 个义项，按常用程度排序；不确定的字段留空字符串，不要编造。不要输出解释。',
      },
      { role: 'user', content: `单词：${normalizeTerm(term)}` },
    ],
    { json: true, temperature: 0.1, maxTokens: 500, timeout: 12000 }
  );
  const parsed = parseJSON(raw);
  if (!parsed) return null;
  const senses = Array.isArray(parsed.senses)
    ? parsed.senses
        .map((s) => ({ pos: String(s.pos || ''), def: String(s.def || ''), zh: String(s.zh || ''), example: '' }))
        .filter((s) => s.zh || s.def)
        .slice(0, 4)
    : [];
  return { phonetic: String(parsed.phonetic || ''), senses };
}

/**
 * 需求 3：基于本单词本已有词汇，让 AI 划分词团与词云。
 * 返回 { clouds: [{ name, clusters: [{ name, wordIds: [] }] }] }
 */
export async function buildClouds(words) {
  if (words.length < 2) return [];
  const list = words
    .map((w, i) => `${i}. ${w.term}${w.meaningZh ? `（${w.meaningZh}）` : ''}`)
    .join('\n');
  const raw = await chat(
    [
      {
        role: 'system',
        content:
          '你是英语词汇语义网络整理器。把给定单词组织成「词云—词团」两级结构。' +
          '词团=彼此关系紧密的一组词（同义/反义/同词根变体/拼写易混/同一主题）；词云=若干相关词团的集合。' +
          '要求：1~3 个词云；每个词云 2~5 个词团；每个词团 2~6 个单词；' +
          '同一个单词可以出现在多个词团里（用于体现重叠）；词团名与词云名用简短中文（不超过 8 字）。' +
          '只输出 JSON：{"clouds":[{"name":"词云名","clusters":[{"name":"词团名","words":[单词,...]}]}]}，' +
          'words 里必须使用输入列表中的原词，不要输出解释。',
      },
      { role: 'user', content: `单词列表：\n${list}` },
    ],
    { json: true, temperature: 0.3, maxTokens: 2000, timeout: 90000 }
  );
  const parsed = parseJSON(raw);
  const clouds = Array.isArray(parsed?.clouds) ? parsed.clouds : [];
  const byTerm = new Map(words.map((w) => [String(w.term).toLowerCase(), w.id]));
  return clouds
    .map((c) => {
      const clusters = (Array.isArray(c.clusters) ? c.clusters : [])
        .map((k) => {
          const ids = [];
          for (const t of Array.isArray(k.words) ? k.words : []) {
            const id = byTerm.get(String(t).toLowerCase());
            if (id && !ids.includes(id)) ids.push(id);
          }
          return { name: String(k.name || '').trim() || '未命名词团', wordIds: ids };
        })
        .filter((k) => k.wordIds.length >= 1);
      return { name: String(c.name || '').trim() || '词云', clusters };
    })
    .filter((c) => c.clusters.length);
}

/** 测试连接 */

/* ---------------- 拼写检查 ---------------- */

const spellCache = new Map();

/**
 * 判断一个词是否为常见英文单词的正确拼写。
 * 返回 { correct: true } 或 { correct: false, word, phonetic, senses:[{pos, zh}] }
 */
export async function checkSpelling(term) {
  const raw = String(term || '').trim();
  if (!raw) return { correct: true };
  const cacheKey = raw.toLowerCase();
  if (spellCache.has(cacheKey)) return spellCache.get(cacheKey);

  const ask =
    '判断这个字符串是否为一个正确拼写的常见英文单词：' + raw + '\n\n' +
    '如果它是正确的英文单词（常见的派生词也算），返回 {"correct":true}。\n' +
    '如果它只是某个常见英文单词的拼写错误（多字母、少字母、字母顺序错、明显误拼），返回：\n' +
    '{"correct":false,"word":"正确拼写（全小写）","phonetic":"/音标/",' +
    '"senses":[{"pos":"词性缩写如 n.","zh":"中文释义"}]}\n' +
    'senses 最多两条，按最常用顺序；音标用国际音标并带斜杠；中文释义不超过 12 个字。\n' +
    '如果无法判断（专有名词、生僻词、非英语），一律返回 {"correct":true}。';

  const text = await chat(
    [
      { role: 'system', content: '你是英语拼写检查器。只输出 JSON，不要输出解释。' },
      { role: 'user', content: ask },
    ],
    { json: true, temperature: 0, maxTokens: 260, timeout: 20000 },
  );

  const data = parseJSON(text) || {};
  let result = { correct: true };

  if (data.correct === false) {
    const word = String(data.word || '').trim().toLowerCase();
    const looksLikeWord = /^[a-z][a-z'-]*$/.test(word);
    if (looksLikeWord && word && word !== cacheKey) {
      const phoneticRaw = String(data.phonetic || '').trim().replace(/^\/+|\/+$/g, '');
      const phonetic = phoneticRaw ? '/' + phoneticRaw + '/' : '';
      const senses = (Array.isArray(data.senses) ? data.senses : [])
        .map((x) => ({
          pos: String((x && x.pos) || '').trim().slice(0, 10),
          zh: String((x && x.zh) || '').trim().slice(0, 20),
        }))
        .filter((x) => x.zh)
        .slice(0, 2);
      result = { correct: false, word, phonetic, senses };
    }
  }

  spellCache.set(cacheKey, result);
  return result;
}

export async function testConnection() {
  const raw = await chat(
    [{ role: 'user', content: '回复两个字：正常' }],
    { maxTokens: 20, temperature: 0 }
  );
  return String(raw).trim();
}
