/* 添加单词：自动获取词典信息 + 手动/AI 选择多个单词本 */

import { getBooks, addTerm, updateWord, getWordByTerm, getBooksOfWord, getSettings } from './store.js';
import { icon, toast, openModal } from './ui.js';
import { el, debounce, looksEnglish } from './util.js';
import { enrichTerm, pronounce } from './dict.js';
import { hasAI, classifyWord, translateWord, translateSenses, describeWord, checkSpelling } from './ai.js';
import { vs } from './viewstate.js';
import { posAbbr, posClass, sensesSig } from './format.js';

const aiClient = () =>
  hasAI()
    ? { translateWord, translateSenses, describeWord }
    : null;

const splitTerms = (raw) =>
  String(raw || '')
    .split(/[\n,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * 限制同时进行的补全请求数。
 * 一次录入多个单词时，原来是把所有请求一起打出去：免费词典接口对并发很敏感，
 * 实测 4 个词并发要 8~11 秒、还有 1 个直接失败；限成 2 路之后既快又稳。
 */
function runLimited(tasks, limit, onIdle) {
  const queue = tasks.slice();
  let running = 0;
  let finished = 0;
  let fired = false;
  const done = () => {
    finished++;
    if (finished === tasks.length && !fired) { fired = true; if (onIdle) onIdle(); }
  };
  const pump = () => {
    while (running < limit && queue.length) {
      const task = queue.shift();
      running++;
      Promise.resolve()
        .then(task)
        .catch(() => {})
        .finally(() => { running--; done(); pump(); });
    }
  };
  if (!tasks.length) { if (onIdle) onIdle(); return; }
  pump();
}

export function openAddWordDialog({ preselectBookId = null, initialTerm = '' } = {}) {
  const books = getBooks();
  const selected = new Set();
  if (preselectBookId) selected.add(preselectBookId);

  let preview = null;
  let previewTerm = '';
  let enrichSeq = 0;
  const enrichCache = new Map();

  const body = el('div', {});

  /* 输入 */
  const input = el('input', {
    class: 'text-input big',
    placeholder: '输入单词，多个可用逗号或换行分隔',
    value: initialTerm,
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  });
  const inputField = el('div', { class: 'field' });
  inputField.appendChild(input);
  body.appendChild(inputField);

  /* 预览 */
  const previewHost = el('div', { style: 'margin-bottom:18px' });
  body.appendChild(previewHost);

  /* 单词本选择 */
  const bookField = el('div', { class: 'field' });
  const labelRow = el('div', { class: 'field-label' });
  labelRow.appendChild(el('span', { text: '放入哪些单词本' }));

  const aiBtn = el('button', {
    class: 'btn btn-ai',
    style: 'padding:5px 11px;font-size:12px',
    title: hasAI() ? '让 AI 判断该归入哪些单词本' : '请先在设置中配置 AI',
  });
  aiBtn.innerHTML = icon('sparkles', 13) + '<span>AI 智能分类</span>';
  if (!hasAI()) aiBtn.style.opacity = '0.55';
  labelRow.appendChild(aiBtn);
  bookField.appendChild(labelRow);

  const chips = el('div', { class: 'book-chips' });
  bookField.appendChild(chips);
  const hint = el('div', { class: 'field-hint', text: '可多选。选中多个时，单词会同时进入每一个单词本，各自独立计数。' });
  bookField.appendChild(hint);
  body.appendChild(bookField);

  /* 渲染 chips */
  const aiPicked = new Set();
  function renderChips() {
    chips.innerHTML = '';
    for (const b of books) {
      const on = selected.has(b.id);
      const chip = el('button', {
        class: `book-chip${on ? ' on' : ''}`,
        style: `--chip-color:${b.color};--chip-bg:${b.color}1c`,
        'aria-pressed': String(on),
      });
      chip.appendChild(el('span', { text: b.name }));
      if (aiPicked.has(b.id) && on) chip.appendChild(el('span', { class: 'ai-mark', text: 'AI' }));
      chip.addEventListener('click', () => {
        if (selected.has(b.id)) { selected.delete(b.id); aiPicked.delete(b.id); }
        else selected.add(b.id);
        renderChips();
      });
      chips.appendChild(chip);
    }
    const note = getWordByTerm(currentSingle()) ;
    hint.textContent = note && selected.size
      ? '该单词已存在，此次记录会让它在所选每个单词本中的权重 +1。'
      : '可多选。选中多个时，单词会同时进入每一个单词本，各自独立计数。';
  }

  function currentSingle() {
    const parts = splitTerms(input.value);
    return parts.length === 1 ? parts[0] : '';
  }

  /* 预览渲染 */
  function renderPreview(state) {
    previewHost.innerHTML = '';
    const term = previewTerm;
    if (!term) return;

    const card = el('div', { class: 'preview-card' });
    const head = el('div', { class: 'preview-head' });
    head.appendChild(el('span', { class: 'preview-term', text: term }));
    if (state?.phonetic) head.appendChild(el('span', { class: 'preview-phonetic', text: state.phonetic }));

    if (state?.phonetic || state?.audio) {
      const sp = el('button', { class: 'speak-btn', title: '发音' });
      sp.innerHTML = icon('volume', 14);
      sp.addEventListener('click', () => {
        pronounce(term, { audio: state.audio, rate: getSettings().ttsRate });
      });
      head.appendChild(sp);
    }
    card.appendChild(head);

    if (state?.senses?.length) {
      const senseWrap = el('div', { class: 'preview-senses' });
      for (const s of state.senses.slice(0, 3)) {
        const row = el('div', { class: 'preview-sense' });
        const ab = posAbbr(s.pos);
        if (ab) row.appendChild(el('span', { class: 'pos-tag', text: ab }));
        // 中文没取到时不把英文释义塞进来，免得看起来像「已经查到了中文」
        row.appendChild(el('span', { class: 'preview-sense-zh', text: s.zh || '' }));
        if (s.zh) senseWrap.appendChild(row);
      }
      if (senseWrap.children.length) card.appendChild(senseWrap);
      else card.appendChild(el('div', { class: 'preview-state', text: '中文释义暂时没取到（翻译接口限流），可稍后点详情里的「重新获取」' }));
    } else if (state?.pos?.length) {
      const posWrap = el('div', { class: 'preview-pos' });
      for (const p of state.pos.slice(0, 5)) {
        posWrap.appendChild(el('span', { class: 'pos-tag', text: posAbbr(p.tag) }));
      }
      card.appendChild(posWrap);
    }
    if (!state?.senses?.length && state?.meaningZh) {
      card.appendChild(el('div', { class: 'preview-meaning', text: state.meaningZh }));
    }

    if (state === 'loading') {
      card.appendChild(el('div', { class: 'preview-state loading', text: '正在获取音标与释义' }));
    } else if (state === 'none') {
      card.appendChild(el('div', { class: 'preview-state', text: '未查到词典信息，可稍后手动补充释义' }));
    } else if (state === 'off') {
      card.appendChild(el('div', { class: 'preview-state', text: '已关闭自动释义，可添加后在详情里补充' }));
    }
    previewHost.appendChild(card);
  }

  /* 拼写检查（仅在配置了 AI 且设置里开启时生效） */
  const spellHost = el('div', { class: 'spell-host' });
  body.insertBefore(spellHost, previewHost);

  let spellDismissed = false;
  let spellSeq = 0;
  let spellModal = null;

  function clearSpell() {
    spellSeq++;
    spellHost.innerHTML = '';
    spellHost.classList.remove('inline');
    document.querySelectorAll('.spell-card.float, .spell-card.strip').forEach((n) => n.remove());
  }

  /** 桌面浮在弹窗旁边；手机则贴在弹窗底部按钮上方，保证始终可见 */
  function placeSpell(card) {
    const modal = spellModal || card.closest('.modal');
    const tight = window.matchMedia('(max-width: 760px)').matches;
    const gap = 14;
    const width = 268;

    // 手机（或放不下时）：跟在输入框下面，随正文自然排列
    const toStrip = () => {
      card.classList.remove('float', 'strip');
      card.style.left = '';
      card.style.top = '';
      card.style.bottom = '';
      spellHost.classList.add('inline');
      if (card.parentNode !== spellHost) spellHost.appendChild(card);
    };

    const toBeside = () => {
      const box = modal.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      const rightSpace = window.innerWidth - box.right - gap;
      const leftSpace = box.left - gap;
      if (rightSpace < width && leftSpace < width) return false;
      card.classList.remove('inline', 'strip');
      card.classList.add('float');
      if (card.parentNode !== document.body) document.body.appendChild(card);
      card.style.bottom = '';
      const x = rightSpace >= width ? box.right + gap : box.left - gap - width;
      const y = Math.max(12, Math.min(field.top - 6, window.innerHeight - 160));
      card.style.left = Math.round(x) + 'px';
      card.style.top = Math.round(y) + 'px';
      return true;
    };

    spellHost.classList.remove('inline');
    if (!modal || tight) { toStrip(); return; }
    if (!toBeside()) toStrip();
  }

  function renderSpell(sug) {
    if (!spellModal) spellModal = body.closest('.modal');
    spellHost.innerHTML = '';

    const card = el('div', { class: 'spell-card' });

    const head = el('div', { class: 'spell-head' });
    head.appendChild(el('span', { class: 'spell-title', text: '猜你想填' }));
    const closeBtn = el('button', { class: 'spell-close', type: 'button', 'aria-label': '关闭提示' });
    closeBtn.innerHTML = icon('x', 13);
    closeBtn.addEventListener('click', () => { spellDismissed = true; clearSpell(); });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const wordBtn = el('button', { class: 'spell-word', type: 'button', title: '点击替换为这个拼写', text: sug.word });
    wordBtn.addEventListener('click', () => {
      input.value = sug.word;
      input.focus();
      const end = input.value.length;
      try { input.setSelectionRange(end, end); } catch (e) { /* 忽略 */ }
      clearSpell();
      runEnrich();
      renderChips();
    });
    card.appendChild(wordBtn);
    card.appendChild(el('div', { class: 'spell-use', text: '点击替换' }));

    if (sug.phonetic) card.appendChild(el('div', { class: 'spell-phon', text: sug.phonetic }));

    if (sug.senses && sug.senses.length) {
      const list = el('div', { class: 'spell-senses' });
      for (const item of sug.senses) {
        const row = el('div', { class: 'spell-sense' });
        if (item.pos) {
          row.appendChild(el('span', { class: `pos-tag ${posClass(item.pos)}`, text: posAbbr(item.pos) }));
        }
        row.appendChild(el('span', { text: item.zh }));
        list.appendChild(row);
      }
      card.appendChild(list);
    }

    const foot = el('div', { class: 'spell-foot' });
    const info = el('button', {
      class: 'spell-info',
      type: 'button',
      text: '!',
      title: '可在「设置 → 拼写检查」中关闭',
      'aria-label': '可在设置中关闭拼写检查',
    });
    info.addEventListener('click', () => toast('可在「设置 → 拼写检查」中关闭该功能', 'default', 2600));
    foot.appendChild(info);
    card.appendChild(foot);

    spellHost.appendChild(card);
    placeSpell(card);
    // 弹窗入场动画期间先量到的位置可能偏，动画结束后再定一次位
    [120, 320, 700].forEach((ms) => setTimeout(() => {
      if (card.isConnected) placeSpell(card);
    }, ms));
  }

  const runSpell = debounce(async () => {
    if (spellDismissed) return;
    const st = getSettings();
    if (!st.spellcheck || !hasAI()) { clearSpell(); return; }
    const parts = splitTerms(input.value);
    if (parts.length !== 1) { clearSpell(); return; }
    const term = parts[0];
    if (term.length < 3 || !looksEnglish(term)) { clearSpell(); return; }
    if (getWordByTerm(term)) { clearSpell(); return; }

    const seq = ++spellSeq;
    try {
      const res = await checkSpelling(term);
      if (seq !== spellSeq) return;
      if (res && res.correct === false && res.word) renderSpell(res);
      else clearSpell();
    } catch (e) {
      if (seq === spellSeq) clearSpell();
    }
  }, 1500);

  function replaceSpellCard() {
    const card = document.querySelector('.spell-card.float, .spell-card.strip');
    if (card) placeSpell(card);
  }
  window.addEventListener('resize', replaceSpellCard);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', replaceSpellCard);
    window.visualViewport.addEventListener('scroll', replaceSpellCard);
  }

  /* 自动补全信息 */
  const runEnrich = debounce(async () => {
    const parts = splitTerms(input.value);
    if (parts.length !== 1) {
      previewTerm = '';
      previewHost.innerHTML = '';
      if (parts.length > 1) {
        previewHost.appendChild(el('div', {
          class: 'preview-state',
          style: 'font-size:13px;color:var(--ink-3);padding:4px 2px',
          text: `将一次录入 ${parts.length} 个单词`,
        }));
      }
      return;
    }
    const term = parts[0];
    previewTerm = term;
    const s = getSettings();
    if (!s.autoEnrich) { renderPreview('off'); return; }
    if (!looksEnglish(term)) { renderPreview('none'); return; }

    if (enrichCache.has(term.toLowerCase())) {
      const cached = enrichCache.get(term.toLowerCase());
      if (cached.pending) renderPreview('loading');
      else renderPreview(cached.data);
      return;
    }

    const seq = ++enrichSeq;
    renderPreview('loading');

    const promise = enrichTerm(term, { aiClient: aiClient(), useDictApi: true })
      .then((data) => {
        if (seq === enrichSeq) {
          const found = data.phonetic || data.pos?.length || data.senses?.length || data.meaningZh;
          renderPreview(found ? data : 'none');
        }
        enrichCache.set(term.toLowerCase(), { data });
        return data;
      })
      .catch((e) => {
        console.warn('[add] 补全失败', e);
        if (seq === enrichSeq) renderPreview('none');
        return null;
      });
    enrichCache.set(term.toLowerCase(), { pending: true, promise });
  }, 480);

  input.addEventListener('input', () => { runEnrich(); renderChips(); runSpell(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
  });

  /* AI 分类 */
  aiBtn.addEventListener('click', async () => {
    if (!hasAI()) {
      toast('请先在「设置 → AI 服务」中填入 API Key', 'error', 3000);
      return;
    }
    const term = currentSingle();
    if (!term) { toast('AI 分类一次处理一个单词，请只输入一个', 'error'); return; }
    aiBtn.disabled = true;
    const old = aiBtn.innerHTML;
    aiBtn.innerHTML = '<span>判断中…</span>';
    try {
      const ids = await classifyWord(term, books);
      if (!ids.length) { toast('AI 认为暂不适合归入现有单词本，可手动选择', 'default', 3000); return; }
      selected.clear();
      aiPicked.clear();
      for (const id of ids) { selected.add(id); aiPicked.add(id); }
      renderChips();
      toast(`AI 建议归入 ${ids.length} 个单词本`, 'success');
    } catch (e) {
      toast(`AI 分类失败：${String(e.message || e).slice(0, 50)}`, 'error', 3600);
    } finally {
      aiBtn.innerHTML = old;
      aiBtn.disabled = false;
    }
  });

  /* 底部按钮 */
  const foot = el('div', { style: 'display:flex;gap:9px;width:100%;align-items:center' });
  const countLine = el('span', { style: 'font-size:12.5px;color:var(--ink-3)' });
  const cancel = el('button', { class: 'btn btn-quiet', text: '取消' });
  const ok = el('button', { class: 'btn btn-primary' });
  ok.innerHTML = icon('plus', 16) + '<span>添加</span>';
  cancel.addEventListener('click', () => ref.close());
  ok.addEventListener('click', submit);
  foot.append(countLine, el('div', { class: 'spacer', style: 'flex:1' }), cancel, ok);

  const ref = openModal({
    title: '添加单词',
    subtitle: '自动获取音标、发音、词性与中文释义',
    body, footer: foot,
    // 关闭弹窗（含点暗区、Esc、取消）时一并收起浮动提示，避免小卡片残留
    onClose: () => clearSpell(),
  });

  input.addEventListener('input', () => {
    const n = splitTerms(input.value).length;
    countLine.textContent = n > 1 ? `${n} 个单词` : '';
  });

  /* 提交 */
  async function submit() {
    const parts = splitTerms(input.value);
    if (!parts.length) { toast('请先输入单词', 'error'); input.focus(); return; }
    if (!selected.size) { toast('请至少选择一个单词本', 'error'); return; }

    const ids = [...selected];
    const created = [];
    const tasks = [];
    const missing = [];
    for (const term of parts) {
      const res = addTerm(term, ids);
      if (!res) continue;
      created.push(res);

      // 若预览数据已就绪，补写进去
      const cached = enrichCache.get(term.toLowerCase());
      const apply = (data) => {
        if (!data) return;
        updateWord(res.word.id, {
          phonetic: data.phonetic || res.word.phonetic,
          audio: data.audio || res.word.audio,
          pos: data.pos?.length ? data.pos : res.word.pos,
          senses: data.senses?.length ? data.senses : res.word.senses,
          // 「常见意思」优先用整词翻译（bladder → 膀胱），义项翻译只作补充
          meaningZh: res.word.meaningZh || data.meaningZh,
          enrichState: data.enrichState || 'done',
          // 记下「词典/AI 给的原始顺序」，用户把卡片改回这个顺序就算没改过
          autoSig: sensesSig(data.senses || []),
        });
      };
      // 没拿到任何中文就记一笔，录入结束后统一提示，不再「默默什么都没有」
      const check = (data) => {
        const hasZh = Boolean(data && (data.meaningZh || (data.senses || []).some((x) => x.zh)));
        if (!hasZh) missing.push(term);
      };
      // 用「惰性启动」的写法：任务真正轮到自己时才发请求，
      // 否则下面的并发池只是排了 then，请求还是同一瞬间全打出去
      const fill = (start) => () => start().then((data) => { apply(data); check(data); });
      const scheduled = getSettings().autoEnrich && looksEnglish(term);
      // 整词译法（膀胱这种）先发出去：它既用于「先出一行中文」，
      // 也交给后面的补全流程当「常见意思」，同一个请求不重复发
      const glossP = (scheduled && hasAI()) ? translateWord(term).catch(() => '') : null;

      if (cached?.data) { apply(cached.data); check(cached.data); }
      else if (cached?.pending) {
        updateWord(res.word.id, { enrichState: 'translating' });
        tasks.push(fill(() => cached.promise.catch(() => null)));
      } else if (scheduled) {
        updateWord(res.word.id, { enrichState: 'translating' });
        tasks.push(fill(() => enrichTerm(term, { aiClient: aiClient(), useDictApi: true, glossPromise: glossP })));
      } else {
        updateWord(res.word.id, { enrichState: 'manual' });
      }

      // 整词中文一到就写进列表（通常 1 秒内）；音标与义项稍后补齐
      if (glossP) {
        const id = res.word.id;
        glossP.then((out) => {
          const z = String(out || '').trim();
          if (!z) return;
          const cur = getWordByTerm(term);
          if (cur && !cur.meaningZh) updateWord(id, { meaningZh: z });
        }).catch(() => {});
      }
    }

    if (!created.length) { toast('添加失败', 'error'); return; }

    // 多词一起录入时最多两路并发，避免免费接口把并发当成刷量
    runLimited(tasks, 2, () => {
      const uniq = Array.from(new Set(missing));
      if (!uniq.length) return;
      setTimeout(() => {
        toast(`${uniq.length} 个单词没取到中文释义，可点工具栏「补全释义」重试`, 'default', 4500);
      }, 2200);
    });

    const first = created[0].word;
    vs.highlightId = first.id;
    ref.close();

    const names = ids.map((id) => books.find((b) => b.id === id)?.name).filter(Boolean);
    if (parts.length === 1) {
      const w = created[0].results;
      const upgraded = w.filter((r) => !r.isNew);
      if (upgraded.length) {
        toast(`「${first.term}」权重 +1（${names.join('、')}）`, 'success', 2400);
      } else {
        toast(`已加入 ${names.length} 个单词本`, 'success', 2000);
      }
    } else {
      toast(`已录入 ${created.length} 个单词`, 'success');
    }
    window.dispatchEvent(new CustomEvent('vn:data-changed'));
  }

  // 初始
  renderChips();
  if (initialTerm) runEnrich();
  setTimeout(() => { input.focus(); input.select(); }, 80);
}
