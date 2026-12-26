/* ==========================================================================
   조용한 문학 서재 — Quiet Library App
   ========================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ helpers */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const LS = {
    settings: 'library.settings.v1',
    progress: 'library.progress.v1',
    bookmarks: 'library.bookmarks.v1',
    notes: 'library.notes.v1',
    dict: 'library.dict.v1',
    sent: 'library.sent.v1',
    audio: 'library.audio.v1'
  };
  const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
  const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/models/';

  function readLS(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
    catch (e) { return fallback; }
  }
  function writeLS(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage full or disabled */ }
  }
  function hashStr(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function decodeEntities(s) {
    const ta = document.createElement('textarea');
    ta.innerHTML = s;
    return ta.value;
  }
  function stripTags(s) {
    let t = String(s || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ');
    t = t.replace(/<[^>]*>/g, ' ');
    return decodeEntities(t).replace(/\s+/g, ' ').trim();
  }
  function timeAgo(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - ts);
    const m = Math.floor(diff / 60000);
    if (m < 1) return '방금 전';
    if (m < 60) return m + '분 전';
    const h = Math.floor(m / 60);
    if (h < 24) return h + '시간 전';
    const d = Math.floor(h / 24);
    if (d < 30) return d + '일 전';
    const dt = new Date(ts);
    return (dt.getMonth() + 1) + '월 ' + dt.getDate() + '일';
  }

  /* ------------------------------------------------------------------ settings */
  const DEFAULT_SETTINGS = {
    theme: 'sepia', fontSize: 19, lineHeight: 1.8, mode: 'page', spread: 'auto',
    gemini: { key: '', model: GEMINI_DEFAULT_MODEL }
  };
  function loadSettings() {
    const raw = readLS(LS.settings, null) || {};
    const s = Object.assign({}, DEFAULT_SETTINGS, raw);
    s.gemini = Object.assign({}, DEFAULT_SETTINGS.gemini, raw.gemini || {});
    if (['paper', 'sepia', 'night'].indexOf(s.theme) < 0) s.theme = 'sepia';
    s.fontSize = clamp(Math.round(Number(s.fontSize) || 19), 15, 26);
    s.lineHeight = [1.6, 1.8, 2.0].indexOf(Number(s.lineHeight)) >= 0 ? Number(s.lineHeight) : 1.8;
    if (['page', 'scroll'].indexOf(s.mode) < 0) s.mode = 'page';
    if (['auto', 'single', 'double'].indexOf(s.spread) < 0) s.spread = 'auto';
    return s;
  }

  const state = {
    catalog: null,
    genre: 'all',
    settings: loadSettings(),
    book: null, bookMeta: null, slug: null,
    chapterIndex: 0,
    chapterChars: [],
    chapterCols: {},
    layoutSig: '',
    columns: 1, pageIndex: 0, pageCount: 1, perView: 1,
    pageW: 360, pageH: 600, padX: 32, padTop: 38, padBot: 40,
    audioData: null,
    progress: readLS(LS.progress, {}) || {},
    bookmarks: readLS(LS.bookmarks, {}) || {},
    notes: readLS(LS.notes, {}) || {},
    dictCache: readLS(LS.dict, {}) || {},
    sentCache: readLS(LS.sent, {}) || {},
    gesture: null,
    activeWordEl: null,
    activeWord: null,
    activeSentence: null,
    wordToken: 0,
    sheetToken: 0,
    sheetGhostUntil: 0,
    sheetTs: -1,
    audioHiTs: -1,
    tsSlug: null, tsData: null, tsPromise: null, tsSentences: null, sidTs: null, tsEls: null,
    seg: { on: false, idx: -1, start: 0, end: 0, token: 0, iv: 0, raf: 0, wasPlaying: false },
    drawerTab: 'toc',
    settingsOpen: false,
    progressTimer: null,
    flipTimer: null,
    toastTimer: null
  };

  /* ------------------------------------------------------------------ theme & fonts */
  function applyTheme() {
    document.body.dataset.readerTheme = state.settings.theme;
  }
  function applyFontVars() {
    const rv = $('#readerView');
    if (!rv) return;
    rv.style.setProperty('--reader-font', state.settings.fontSize + 'px');
    rv.style.setProperty('--reader-leading', String(state.settings.lineHeight));
  }

  /* ------------------------------------------------------------------ Gemini (검증된 ml-repo AQ. 패턴) */
  function cleanKey(key) { return String(key == null ? '' : key).trim(); }
  function geminiKeyProblem(key) {
    const k = String(key == null ? '' : key).trim();
    if (!k) return 'empty';
    if (/\s/.test(k)) return 'space';
    if (k.length < 8) return 'short';
    return '';
  }
  function geminiConfig() {
    const g = state.settings.gemini || {};
    return { key: cleanKey(g.key), model: String(g.model || GEMINI_DEFAULT_MODEL) };
  }
  function geminiReady() { return Boolean(geminiConfig().key); }
  function geminiError(err) {
    const c = (err && err.code) || '';
    if (c === 'no_key') return 'API 키가 없어요';
    if (c === 'bad_key') {
      const s = Number(err && err.status) || 0;
      if (s === 404) return '모델 이름이 맞지 않아요 — 모델 칸을 확인해 주세요';
      return 'API 키가 맞지 않아요 — 설정에서 키를 다시 확인해 주세요';
    }
    if (c === 'rate') return '잠깐 사용량이 넘었어요 — 1분 뒤에 다시 시도해 주세요';
    if (c === 'network') return 'Gemini에 연결하지 못했어요 — 인터넷을 확인해 주세요';
    if (c === 'invalid_json') return 'Gemini 응답을 읽지 못했어요 — 한 번 더 시도해 주세요';
    return 'Gemini가 응답하지 못했어요' + (err && err.status ? ' (HTTP ' + err.status + ')' : '');
  }
  function geminiJson(prompt, opts) {
    const cfg = geminiConfig();
    if (!cfg.key) return Promise.reject({ code: 'no_key' });
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, (opts && opts.timeout) || 45000);
    return fetch(GEMINI_API + encodeURIComponent(cfg.model || GEMINI_DEFAULT_MODEL) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
      }),
      signal: ctl.signal
    }).then(res => {
      clearTimeout(timer);
      if (!res.ok) {
        return res.text().then(text => {
          throw { code: res.status === 429 ? 'rate' : (res.status >= 400 && res.status < 500 ? 'bad_key' : 'failed'), status: res.status, detail: String(text || '').slice(0, 200) };
        });
      }
      return res.json();
    }).catch(err => {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw { code: 'network' };
      if (err && (err.code || err.status)) throw err;
      throw { code: 'network' };
    }).then(json => {
      let text = '';
      try { text = (json.candidates[0].content.parts || []).map(p => p.text || '').join(''); } catch (e) { text = ''; }
      let parsed = null;
      const cleaned = String(text).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
      try { parsed = JSON.parse(cleaned); } catch (e) {
        const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
        if (a >= 0 && b > a) { try { parsed = JSON.parse(cleaned.slice(a, b + 1)); } catch (e2) { parsed = null; } }
      }
      if (!parsed || typeof parsed !== 'object') throw { code: 'invalid_json' };
      return parsed;
    });
  }

  function langName(lang) { return lang === 'fr' ? '프랑스어' : (lang === 'ko' ? '한국어' : '영어'); }

  function geminiSentence(sentence, lang, meta, chapter) {
    const context = String(sentence).slice(0, 900);
    let prompt;
    if (lang === 'ko') {
      prompt = '당신은 한국 근대문학을 깊이 읽는 문학 편집자입니다. 아래 문장은 ' + (meta.titleKo || meta.title) + ' 중 「' + chapter.title + '」의 한 문장입니다.\n' +
        '원문: "' + context + '"\n' +
        '이 문장을 두 갈래로 조용히 풀어 주세요.\n' +
        '1) translation: 오늘의 독자가 바로 읽을 수 있는 자연스러운 현대어 풀이. 옛 맞춤법과 방언, 생략된 성분은 알맞게 살려 주세요.\n' +
        '2) note: 이 문장의 분위기, 시선, 표현의 멋과 작품 맥락을 2~3문장으로 담담하게 감상해 주세요.\n' +
        '과장하거나 시험 문제처럼 분석하지 말고, 문학 산책을 이끄는 편집자의 말투로 쓰세요. 반드시 JSON으로만 답하세요: {"translation":"현대어 풀이","note":"감상 해설"}';
    } else {
      prompt = 'You are a subtle literary translator and editor. Translate this ' + langName(lang) + ' sentence from "' + meta.title + '" by ' + meta.author + ' into natural, literary Korean.\n' +
        'Original: "' + context + '"\n' +
        'Preserve tone, rhythm, ambiguity and the narrator\'s voice. Avoid flat or over-explained wording. ' +
        'Also add a one-sentence "note" only when a brief nuance (idiom, historical reference, double meaning) genuinely helps the reader; otherwise leave note empty.\n' +
        'Return JSON only: {"translation":"한국어 문학 번역","note":"짧은 해설 또는 빈 문자열"}';
    }
    return geminiJson(prompt, { timeout: 45000 }).then(res => ({
      translation: String(res.translation || '').trim(),
      note: String(res.note || '').trim()
    }));
  }

  function geminiWord(raw, norm, lang, sentence, meta) {
    const ctx = String(sentence).slice(0, 600);
    let prompt;
    if (lang === 'ko') {
      prompt = '당신은 한국 근대문학 어휘에 밝은 국어 편집자입니다. 아래 낱말이 "' + (meta.titleKo || meta.title) + '"의 문장에서 쓰였습니다.\n' +
        '낱말: "' + raw + '"\n문장: "' + ctx + '"\n' +
        '이 낱말의 원형(word), 품사(partOfSpeech: 명사/동사/형용사/부사 등), 현대어 뜻(meaning), 그리고 한자어 표기·옛말·방언·문맥 속 뉘앙스를 담은 짧은 설명(detail)을 주세요. 확실하지 않은 어원은 지어내지 마세요.\n' +
        'JSON으로만 답하세요: {"word":"원형","pronunciation":"","partOfSpeech":"품사","meaning":"현대어 뜻","detail":"문맥·어원 설명"}';
    } else {
      prompt = 'You are a careful literary dictionary editor. The ' + langName(lang) + ' word "' + raw + '" appears in this sentence from "' + meta.title + '" by ' + meta.author + ':\n' +
        '"' + ctx + '"\n' +
        'Give its dictionary form in the original language (word), IPA pronunciation without slashes (pronunciation), Korean part of speech (partOfSpeech: 명사, 동사, 형용사, 부사 등), a concise Korean meaning that fits this context (meaning), and a brief Korean note on nuance or usage if helpful (detail).\n' +
        'Return JSON only: {"word":"dictionary form","pronunciation":"IPA","partOfSpeech":"한국어 품사","meaning":"한국어 뜻","detail":"짧은 설명"}';
    }
    return geminiJson(prompt, { timeout: 30000 }).then(res => ({
      word: String(res.word || norm || raw).trim(),
      pronunciation: String(res.pronunciation || '').trim(),
      partOfSpeech: String(res.partOfSpeech || '').trim(),
      meaning: String(res.meaning || '').trim(),
      detail: String(res.detail || '').trim()
    }));
  }

  /* ------------------------------------------------------------------ word helpers */
  const WORD_RE = /[A-Za-zÀ-ÖØ-öø-ÿŒœÇç]+(?:[’'\-][A-Za-zÀ-ÖØ-öø-ÿŒœÇç]+)*/g;
  const KO_WORD_RE = /[\uAC00-\uD7A3\u4E00-\u9FFF]+/g;

  function normalizeWord(raw, lang) {
    let s = String(raw == null ? '' : raw).trim();
    if (lang === 'ko') return s;
    s = s.toLowerCase();
    s = s.replace(/^[^a-zà-öø-ÿœç]+|[^a-zà-öø-ÿœç’']+$/gi, '');
    s = s.replace(/(’s|'s)$/i, '');
    s = s.replace(/^(?:l|d|j|m|t|s|n|c|qu|jusqu|lorsqu|puisqu|quoiqu)['’]/i, '');
    return s || String(raw || '').trim().toLowerCase();
  }

  function trimCache(obj, max) {
    const keys = Object.keys(obj);
    if (keys.length <= max) return;
    keys.sort((a, b) => (obj[a] && obj[a].ts || 0) - (obj[b] && obj[b].ts || 0));
    keys.slice(0, keys.length - max).forEach(k => { delete obj[k]; });
  }
  function dictCacheKey(norm, lang) { return lang + ':' + norm + ':' + (geminiReady() ? 'gemini' : 'free'); }
  function sentCacheKey(sentence, lang) { return lang + ':' + hashStr(String(sentence).slice(0, 500)) + ':' + (geminiReady() ? 'gemini' : 'free'); }

  /* ------------------------------------------------------------------ free fallbacks (no key) */
  function fetchT(url, opts, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms || 8000);
    const o = Object.assign({}, opts || {}, { signal: ctl.signal });
    return fetch(url, o).finally(() => clearTimeout(timer));
  }
  function googleTranslate(text, sl, tl) {
    const url = 'https://translate.googleapis.com/translate_a/single?' + new URLSearchParams({ client: 'gtx', sl: sl, tl: tl || 'ko', dt: 't', q: String(text) }).toString();
    return fetchT(url, {}, 4200).then(r => { if (!r.ok) throw new Error('gtx ' + r.status); return r.text(); }).then(txt => {
      let data;
      try { data = JSON.parse(txt); } catch (e) { throw new Error('gtx parse'); }
      if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('gtx bad');
      const out = data[0].map(seg => (seg && seg[0]) || '').join('').trim();
      if (!out) throw new Error('gtx empty');
      return out;
    });
  }
  function chunkText(text, size) {
    const s = String(text);
    if (s.length <= size) return [s];
    const chunks = []; let cur = '';
    const parts = s.split(/(\s+)/);
    for (const p of parts) {
      if ((cur + p).length > size && cur.trim()) { chunks.push(cur.trim()); cur = p.trim() ? p : ''; }
      else cur += p;
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  }
  function myMemoryTranslate(text, sl, tl) {
    const chunks = chunkText(text, 420);
    let chain = Promise.resolve('');
    chunks.forEach((ch, i) => {
      chain = chain.then(prev => {
        const url = 'https://api.mymemory.translated.net/get?' + new URLSearchParams({ q: ch, langpair: sl + '|' + (tl || 'ko') }).toString();
        return fetchT(url, {}, 8000).then(r => { if (!r.ok) throw new Error('mymemory ' + r.status); return r.json(); }).then(d => {
          const t = d && d.responseData && d.responseData.translatedText;
          if (!t || typeof t !== 'string') throw new Error('mymemory empty');
          return prev + (prev && i > 0 ? ' ' : '') + decodeEntities(t).trim();
        });
      });
    });
    return chain;
  }
  function translateAny(text, sl, tl) {
    // 무료 번역: 연결이 고른 MyMemory(중국 대륙에서도 열림) 먼저, 막히면 Google Translate로 이어서
    return myMemoryTranslate(text, sl, tl).then(t => ({ text: t, source: 'MyMemory 번역' }))
      .catch(() => googleTranslate(text, sl, tl).then(t => ({ text: t, source: 'Google 번역' })))
      .catch(() => Promise.reject({ code: 'network' }));
  }
  function mapPos(p) {
    const k = String(p || '').toLowerCase();
    const map = {
      noun: '명사', verb: '동사', adjective: '형용사', adverb: '부사', pronoun: '대명사',
      preposition: '전치사', conjunction: '접속사', interjection: '감탄사', exclamation: '감탄사',
      article: '관사', determiner: '한정사', numeral: '수사', idiom: '관용구', phrase: '구',
      abbreviation: '약어', prefix: '접두사', suffix: '접미사', particle: '조사', proper: '고유명사'
    };
    return map[k] || p || '';
  }
  function lookupDictionaryApi(word) {
    return fetchT('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word), {}, 4500).then(r => {
      if (!r.ok) throw new Error('dictapi ' + r.status);
      return r.json();
    }).then(arr => {
      if (!Array.isArray(arr) || !arr[0]) throw new Error('dictapi empty');
      const e = arr[0];
      let phon = e.phonetic || '';
      if (!phon && Array.isArray(e.phonetics)) { const p = e.phonetics.find(x => x && x.text); if (p) phon = p.text; }
      const m = (e.meanings || [])[0];
      if (!m) throw new Error('dictapi no meaning');
      const def = (m.definitions || [])[0];
      return { phonetic: phon, posRaw: m.partOfSpeech || '', posKo: mapPos(m.partOfSpeech), defEn: def ? def.definition : '' };
    });
  }
  function cleanDefEn(raw) {
    let d = stripTags(raw);
    d = d.replace(/\s*\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
    d = d.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
    const dot = d.indexOf('. ');
    if (dot > 20) d = d.slice(0, dot + 1);
    return d.slice(0, 170);
  }
  function lookupWiktionary(word, lang) {
    return fetchT('https://en.wiktionary.org/api/rest_v1/page/definition/' + encodeURIComponent(word), {}, 5000).then(r => {
      if (!r.ok) throw new Error('wikt ' + r.status);
      return r.json();
    }).then(d => {
      const list = d && d[lang];
      if (!Array.isArray(list) || !list[0]) throw new Error('wikt empty');
      const e = list.find(x => x.partOfSpeech && (x.partOfSpeech !== 'Symbol' && x.partOfSpeech !== 'Punctuation' && x.partOfSpeech !== 'Letter')) || list[0];
      const def = (e.definitions || []).map(x => cleanDefEn(x.definition)).filter(Boolean)[0] || '';
      return { phonetic: '', posRaw: e.partOfSpeech || '', posKo: mapPos(e.partOfSpeech), defEn: def };
    });
  }
  function lookupWiktionaryIpa(word, lang) {
    const host = lang === 'fr' ? 'https://fr.wiktionary.org/w/api.php?' : 'https://en.wiktionary.org/w/api.php?';
    const url = host + new URLSearchParams({ action: 'parse', page: word, prop: 'wikitext', format: 'json', formatversion: '2', origin: '*' }).toString();
    return fetchT(url, {}, 5000).then(r => { if (!r.ok) throw new Error('wikt-ipa ' + r.status); return r.json(); }).then(d => {
      const wt = d && d.parse && d.parse.wikitext;
      if (!wt || typeof wt !== 'string') throw new Error('wikt-ipa empty');
      if (lang === 'fr') {
        const k = wt.indexOf('== {{langue|fr}} ==');
        const seg = k >= 0 ? wt.slice(k) : wt;
        const m = seg.match(/\{\{pron\|([^{}|]+)\|fr(?:\|[^{}]*)?\}\}/);
        if (!m) throw new Error('fr-ipa none');
        return '/' + m[1].trim() + '/';
      }
      const k = wt.indexOf('==English==');
      const seg2 = k >= 0 ? wt.slice(k) : wt;
      const m = seg2.match(/\{\{IPA\|en\|([^{}]+)\}\}/);
      if (!m) throw new Error('en-ipa none');
      const first = m[1].split('|').map(x => x.trim()).find(x => x && x.indexOf('=') < 0 && x !== 'en');
      if (!first) throw new Error('en-ipa empty');
      return '/' + first.replace(/^\//, '').replace(/\/$/, '') + '/';
    }).catch(() => '');
  }
  function freeLookupWord(norm, raw, lang, sentence) {
    const wordForApi = norm || raw;
    return (async () => {
      const wiktLang = lang === 'fr' ? 'fr' : 'en';
      const [wiktRes, ipaRes] = await Promise.allSettled([lookupWiktionary(wordForApi, wiktLang), lookupWiktionaryIpa(wordForApi, lang)]);
      let dict = wiktRes.status === 'fulfilled' ? wiktRes.value : null;
      if (dict && ipaRes.status === 'fulfilled' && ipaRes.value) dict.phonetic = ipaRes.value;
      let meaning = '', source = '기본 사전', defEn = dict && dict.defEn ? dict.defEn : '';
      let detail = '';
      if (defEn) {
        try {
          const tr = await translateAny(defEn, 'en', 'ko');
          meaning = String(tr.text || '').replace(/[.。]\s*$/, '').slice(0, 120);
          source = tr.source + ' · 기본 사전';
        } catch (e) { meaning = ''; }
        detail = '영영 풀이 · ' + defEn.slice(0, 140);
      }
      if (!meaning) {
        try {
          const tr2 = await translateAny(wordForApi, lang, 'ko');
          meaning = String(tr2.text || '').slice(0, 120);
          source = tr2.source;
          detail = defEn ? '영영 풀이 · ' + defEn.slice(0, 140) : '';
        } catch (e2) {
          if (!dict && lang === 'en') { try { dict = await lookupDictionaryApi(wordForApi); defEn = dict.defEn || ''; } catch (e3) { dict = null; } }
          if (defEn) { meaning = defEn; detail = ''; source = '기본 사전'; }
          else throw { code: 'failed' };
        }
      }
      return {
        word: wordForApi, original: raw, phonetic: (dict && dict.phonetic) || '', pronunciation: (dict && dict.phonetic) || '',
        partOfSpeech: (dict && dict.posKo) || '', meaning: meaning || defEn || '', detail: detail, source: source
      };
    })();
  }

  /* ------------------------------------------------------------------ Korean built-in glossary */
  function koGlossary() { return (typeof window !== 'undefined' && window.KO_GLOSSARY) || {}; }
  function koWorkNotes() { return (typeof window !== 'undefined' && window.KO_WORK_NOTES) || {}; }
  const KO_PARTICLE_RE = /(으로서|으로써|에서는|에서도|에게는|에게도|한테|께서|은|는|이|가|을|를|에|에서|에게|께|으로|로|와|과|도|만|의|야|아|여|이여|시여|다|라|고|면|며|서)$/;
  const KO_KEYS_BY_LEN = (function () {
    const keys = Object.keys(koGlossary());
    keys.sort((a, b) => b.length - a.length);
    return keys;
  })();

  function lookupKoGlossary(rawWord) {
    const g = koGlossary();
    const raw = String(rawWord || '').trim();
    if (!raw) return null;
    let cur = raw;
    for (let pass = 0; pass < 3; pass++) {
      if (g[cur]) return { headword: cur, entry: g[cur] };
      const stripped = cur.replace(KO_PARTICLE_RE, '');
      if (stripped && stripped !== cur) { cur = stripped; continue; }
      break;
    }
    if (g[cur]) return { headword: cur, entry: g[cur] };
    // 활용형·조사 결합형: 어휘집 표제어로 시작하는 짧은 꼬리 허용
    for (const k of KO_KEYS_BY_LEN) {
      if (k.length >= 2 && raw.indexOf(k) === 0) {
        const rest = raw.slice(k.length);
        if (rest.length <= 3 && /^[\uAC00-\uD7A3]+$/.test(rest)) return { headword: k, entry: g[k] };
      }
    }
    return null;
  }
  function koLookup(rawWord) {
    const hit = lookupKoGlossary(rawWord);
    if (hit) {
      return {
        word: hit.headword, headword: hit.headword, original: rawWord, phonetic: '',
        partOfSpeech: hit.entry.pos || '', meaning: hit.entry.meaning || '', detail: hit.entry.detail || '',
        source: '기본 어휘 안내', generic: false
      };
    }
    return {
      word: rawWord, headword: rawWord, original: rawWord, phonetic: '', partOfSpeech: '낱말',
      meaning: '작품 속 낱말',
      detail: '기본 어휘 안내 — 이 낱말의 원형과 품사를 떠올리며 문장을 천천히 읽어 보세요. Gemini 키를 입력하면 문맥과 옛말 뉘앙스까지 풀어 드려요.',
      source: '기본 어휘 안내', generic: true
    };
  }

  /* ------------------------------------------------------------------ sentence splitting & chapter HTML */
  const ABBREV_RE = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|St|Rev|Prof|Sr|Jr|vs|etc|e\.g|i\.e|No|Vol|Ch|pp|p|Mme|Mlle|MM|Mgr|cf)\.$/i;

  function splitSentences(text) {
    const s = String(text == null ? '' : text);
    const out = [];
    let start = 0;
    const n = s.length;
    for (let i = 0; i < n; i++) {
      const ch = s[i];
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        let j = i + 1;
        while (j < n && /[.!?…]/.test(s[j])) j++;
        while (j < n && /[”’"'»)\]]/.test(s[j])) j++;
        if (j < n && !/\s/.test(s[j])) { i = j - 1; continue; }
        const segCheck = s.slice(start, j).trim();
        if (ch === '.' && ABBREV_RE.test(segCheck)) { i = j - 1; continue; }
        if (segCheck) out.push(segCheck);
        start = j;
        i = j - 1;
      }
    }
    const tail = s.slice(start).trim();
    if (tail) out.push(tail);
    return out.length ? out : [s.trim()];
  }

  function tokenizeHtml(text, lang) {
    const re = lang === 'ko' ? KO_WORD_RE : WORD_RE;
    re.lastIndex = 0;
    let out = '', last = 0, m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      const w = m[0];
      out += '<span class="w" data-w="' + esc(w) + '">' + esc(w) + '</span>';
      last = m.index + w.length;
    }
    if (last < text.length) out += esc(text.slice(last));
    return out;
  }

  function buildParagraphHtml(p, ci, pi, lang) {
    if (p === '⁂') return '<div class="orn">⁂</div>';
    if (/^· [ivxlcdm]+ ·$/.test(p)) return '<div class="secmark">' + esc(p) + '</div>';
    const isVerse = p.indexOf('\n') >= 0;
    const lines = isVerse ? p.split('\n') : [p];
    let si = 0;
    const renderedLines = lines.map(line => {
      const sents = splitSentences(line);
      return sents.map(sent => {
        const sid = 'c' + ci + 'p' + pi + 's' + (si++);
        return '<span class="sentence" data-sid="' + sid + '">' + tokenizeHtml(sent, lang) + '</span>';
      }).join(' ');
    });
    if (isVerse) return '<p class="para verse" data-p="' + pi + '">' + renderedLines.join('<br>') + '</p>';
    return '<p class="para" data-p="' + pi + '">' + renderedLines.join(' ') + '</p>';
  }

  function buildChapterHtml(chapter, ci, meta) {
    const lang = meta.lang || 'en';
    const kicker = chapter.partKo ? (lang === 'ko' ? chapter.partKo : [chapter.partKo, chapter.partTitle].filter(Boolean).join(' · ')) : (chapter.partTitle || '');
    const titleCls = 'co-title' + (String(chapter.title || '').length > 21 ? ' long' : '');
    let html = '<header class="chapter-opener">';
    if (kicker) html += '<div class="co-kicker">' + esc(kicker) + '</div>';
    html += '<h2 class="' + titleCls + '">' + esc(chapter.title || '') + '</h2>';
    if (chapter.titleKo) html += '<div class="co-sub">' + esc(chapter.titleKo) + '</div>';
    html += '<div class="co-rule"><span>❦</span></div></header>';
    html += chapter.paragraphs.map((p, pi) => buildParagraphHtml(p, ci, pi, lang)).join('');
    return html;
  }

  /* ------------------------------------------------------------------ layout & pagination */
  function isMobileWidth() { return window.innerWidth < 760; }
  function resolvePerView() {
    if (isMobileWidth()) return 1;
    const sp = state.settings.spread;
    if (sp === 'double') return 2;
    if (sp === 'single') return 1;
    return window.innerWidth >= 980 ? 2 : 1;
  }
  function computeMetrics() {
    const stage = $('#readerStage');
    const rect = stage.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const navH = isMobileWidth() ? 50 : 52;
    const availH = Math.max(260, rect.height - navH);
    const perView = resolvePerView();
    const mobile = isMobileWidth();
    let pageW, pageH;
    if (mobile) {
      pageW = Math.max(280, Math.round(w - 20));
      pageH = Math.max(320, Math.round(availH - 10));
    } else {
      const maxShellW = Math.min(w - 56, perView === 2 ? 1200 : 760);
      const shellH = Math.max(360, availH - 30);
      if (perView === 2) {
        pageW = Math.floor(Math.min(maxShellW / 2, shellH * 0.78, 590));
        pageH = Math.min(shellH, Math.round(pageW * 1.40));
      } else {
        pageW = Math.floor(Math.min(maxShellW, shellH * 0.76, 660));
        pageH = Math.min(shellH, Math.round(pageW * 1.38));
      }
      pageH = Math.max(320, pageH);
    }
    const padX = mobile ? Math.max(20, Math.round(pageW * 0.085)) : clamp(Math.round(pageW * 0.085), 30, 52);
    const padTop = mobile ? 38 : 44;
    const padBot = mobile ? 40 : 44;
    return { pageW: pageW, pageH: pageH, padX: padX, padTop: padTop, padBot: padBot, perView: perView };
  }
  function applyMetrics(m) {
    const rv = $('#readerView');
    const shell = $('#bookShell');
    state.pageW = m.pageW; state.pageH = m.pageH; state.padX = m.padX; state.padTop = m.padTop; state.padBot = m.padBot; state.perView = m.perView;
    rv.style.setProperty('--page-w', m.pageW + 'px');
    rv.style.setProperty('--page-h', m.pageH + 'px');
    rv.style.setProperty('--pad-x', m.padX + 'px');
    rv.style.setProperty('--pad-top', m.padTop + 'px');
    rv.style.setProperty('--pad-bot', m.padBot + 'px');
    rv.style.setProperty('--per-view', String(m.perView));
    shell.classList.toggle('double', m.perView === 2);
    shell.classList.toggle('single', m.perView === 1);
  }

  function currentFlowRoot() {
    return state.settings.mode === 'page' ? $('#bookFlow') : $('#scrollPaper');
  }
  function columnOfSid(sid) {
    const flow = $('#bookFlow');
    if (!flow) return null;
    const el = flow.querySelector('.sentence[data-sid="' + sid + '"]');
    if (!el) return null;
    const rects = el.getClientRects();
    const left = (rects && rects.length) ? rects[0].left : el.getBoundingClientRect().left;
    const flowRect = flow.getBoundingClientRect();
    const x = left - flowRect.left;
    return clamp(Math.floor((x + 1) / state.pageW), 0, Math.max(0, state.columns - 1));
  }
  function getAnchorSidPage() {
    const flow = $('#bookFlow');
    const list = flow.querySelectorAll('.sentence');
    if (!list.length) return null;
    const flowRect = flow.getBoundingClientRect();
    const threshold = state.pageIndex * state.perView * state.pageW - 2;
    let lo = 0, hi = list.length - 1, ans = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const el = list[mid];
      const rects = el.getClientRects();
      const left = (rects && rects.length) ? rects[0].left : el.getBoundingClientRect().left;
      const x = left - flowRect.left;
      if (x >= threshold) { ans = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return list[ans] ? list[ans].dataset.sid : null;
  }
  function getAnchorSidScroll() {
    const sc = $('#scrollMode');
    const root = $('#scrollPaper');
    if (!root) return null;
    const top = sc.getBoundingClientRect().top + 26;
    const list = root.querySelectorAll('.sentence');
    if (!list.length) return null;
    for (let i = 0; i < list.length; i++) {
      const r = list[i].getBoundingClientRect();
      if (r.bottom > top) return list[i].dataset.sid;
    }
    return list[list.length - 1].dataset.sid;
  }
  function getScrollRatio() {
    const sc = $('#scrollMode');
    const max = Math.max(1, sc.scrollHeight - sc.clientHeight);
    return clamp(sc.scrollTop / max, 0, 1);
  }

  function applyPageTransform() {
    const flow = $('#bookFlow');
    const x = state.pageIndex * state.perView * state.pageW;
    flow.style.transform = 'translate3d(' + (-x) + 'px,0,0)';
  }
  /* 장 넘김 — 다국어 놀이터(cbTurnNext/cbTurnPrev)와 같은 책장 넘김을 책 전체에 입힌다.
     쪽 넘김(스와이프·버튼·키보드)과 장이 바뀔 때 모두 이 애니메이션을 쓴다. */
  function animateFlip(dir) {
    if (state.settings.mode !== 'page') return;
    const shell = $('#bookShell');
    if (!shell) return;
    shell.classList.remove('lib-turn-next', 'lib-turn-prev');
    void shell.offsetWidth;
    shell.classList.add(dir < 0 ? 'lib-turn-prev' : 'lib-turn-next');
    clearTimeout(state.flipTimer);
    state.flipTimer = setTimeout(() => { shell.classList.remove('lib-turn-next', 'lib-turn-prev'); }, 460);
  }

  function buildChapterPlainHtml(chapter, ci, meta) {
    const lang = meta.lang || 'en';
    const kicker = chapter.partKo ? (lang === 'ko' ? chapter.partKo : [chapter.partKo, chapter.partTitle].filter(Boolean).join(' · ')) : (chapter.partTitle || '');
    const titleCls = 'co-title' + (String(chapter.title || '').length > 21 ? ' long' : '');
    let html = '<header class="chapter-opener">';
    if (kicker) html += '<div class="co-kicker">' + esc(kicker) + '</div>';
    html += '<h2 class="' + titleCls + '">' + esc(chapter.title || '') + '</h2>';
    if (chapter.titleKo) html += '<div class="co-sub">' + esc(chapter.titleKo) + '</div>';
    html += '<div class="co-rule"><span>❦</span></div></header>';
    html += chapter.paragraphs.map((p, pi) => {
      if (p === '⁂') return '<div class="orn">⁂</div>';
      if (/^· [ivxlcdm]+ ·$/.test(p)) return '<div class="secmark">' + esc(p) + '</div>';
      if (p.indexOf('\n') >= 0) return '<p class="para verse" data-p="' + pi + '">' + esc(p).replace(/\n/g, '<br>') + '</p>';
      return '<p class="para" data-p="' + pi + '">' + esc(p) + '</p>';
    }).join('');
    return html;
  }
  let premeasureGen = 0;
  function schedulePremeasure() {
    const gen = ++premeasureGen;
    clearTimeout(state.premeasureTimer);
    const start = () => { if (gen === premeasureGen) runPremeasure(gen); };
    if (document.fonts && document.fonts.ready && document.fonts.status !== 'loaded') {
      state.premeasureTimer = setTimeout(() => { document.fonts.ready.then(start).catch(start); }, 40);
    } else {
      state.premeasureTimer = setTimeout(start, 70);
    }
  }
  function runPremeasure(gen) {
    if (!state.book || gen !== premeasureGen || state.settings.mode !== 'page') return;
    const shell = $('#bookShell');
    if (!shell) return;
    const meas = document.createElement('div');
    meas.className = 'flow no-anim measure-flow';
    meas.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;z-index:-1;transition:none;transform:none;';
    meas.style.width = (state.pageW * state.perView) + 'px';
    meas.style.height = state.pageH + 'px';
    shell.appendChild(meas);
    const list = [];
    for (let i = 0; i < state.book.chapters.length; i++) if (!(i in state.chapterCols)) list.push(i);
    let idx = 0;
    const chunk = () => {
      if (gen !== premeasureGen || !state.book || !document.body.contains(meas)) { try { meas.remove(); } catch (e) {} return; }
      const end = Math.min(list.length, idx + (list.length > 16 ? 1 : 3));
      for (; idx < end; idx++) {
        const ci = list[idx];
        meas.innerHTML = buildChapterHtml(state.book.chapters[ci], ci, state.bookMeta);
        void meas.offsetWidth;
        state.chapterCols[ci] = Math.max(1, Math.round(meas.scrollWidth / state.pageW));
      }
      if (idx < list.length) { setTimeout(chunk, 12); }
      else { try { meas.remove(); } catch (e) {} if (gen === premeasureGen) updatePageChrome(); }
    };
    chunk();
  }

  function layoutPageChapter(anchorSid, opts) {
    opts = opts || {};
    const flow = $('#bookFlow');
    flow.classList.add('no-anim');
    flow.style.transform = 'translate3d(0,0,0)';
    const m = computeMetrics();
    applyMetrics(m);
    void flow.offsetWidth;
    const sig = state.pageW + 'x' + state.pageH + '|' + state.perView + '|' + state.settings.fontSize + '|' + state.settings.lineHeight;
    const sigChanged = sig !== state.layoutSig;
    if (sigChanged) { state.layoutSig = sig; state.chapterCols = {}; }
    const rawW = flow.scrollWidth;
    const cols = Math.max(1, Math.round(rawW / state.pageW));
    state.columns = cols;
    state.chapterCols[state.chapterIndex] = cols;
    state.pageCount = Math.max(1, Math.ceil(cols / state.perView));
    let target = state.pageIndex;
    if (anchorSid) {
      const col = columnOfSid(anchorSid);
      if (col != null) target = Math.floor(col / state.perView);
    }
    if (opts.to === 'last') target = state.pageCount - 1;
    if (opts.to === 'first') target = 0;
    state.pageIndex = clamp(target, 0, state.pageCount - 1);
    applyPageTransform();
    if (opts.dir) animateFlip(opts.dir);
    void flow.offsetWidth;
    requestAnimationFrame(() => { try { flow.classList.remove('no-anim'); } catch (e) {} });
    updatePageChrome();
    if (sigChanged) schedulePremeasure();
    if (opts.flashSid) setTimeout(() => flashSentence(opts.flashSid), 80);
    saveProgressDebounced();
  }

  function layoutScrollChapter(anchorSid, opts) {
    opts = opts || {};
    const scroller = $('#scrollMode');
    applyMetrics(computeMetrics());
    requestAnimationFrame(() => {
      const root = $('#scrollPaper');
      let scrolled = false;
      if (anchorSid && root) {
        const el = root.querySelector('.sentence[data-sid="' + anchorSid + '"]');
        if (el) { el.scrollIntoView({ block: 'center' }); scrolled = true; }
      }
      if (!scrolled) {
        if (typeof opts.scrollRatio === 'number' && opts.scrollRatio > 0) scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) * opts.scrollRatio);
        else if (opts.to === 'last') scroller.scrollTop = scroller.scrollHeight;
        else scroller.scrollTop = 0;
      }
      updatePageChrome();
      if (opts.flashSid) setTimeout(() => flashSentence(opts.flashSid), 120);
      saveProgressDebounced();
    });
  }

  function renderChapterContent(anchorSid, opts) {
    opts = opts || {};
    syncAudioBar();
    const rv = $('#readerView');
    const chapter = state.book.chapters[state.chapterIndex];
    const lang = state.bookMeta.lang || 'en';
    const html = buildChapterHtml(chapter, state.chapterIndex, state.bookMeta);
    rv.classList.toggle('lang-ko', lang === 'ko');
    rv.setAttribute('lang', lang);
    document.body.classList.toggle('reader-ko', lang === 'ko');
    if (state.settings.mode === 'page') {
      $('#pageMode').hidden = false;
      $('#scrollMode').hidden = true;
      $('#scrollPaper').innerHTML = '';
      $('#bookFlow').innerHTML = html;
      decorateCurrentChapter();
      layoutPageChapter(anchorSid || null, opts);
    } else {
      $('#pageMode').hidden = true;
      $('#scrollMode').hidden = false;
      $('#bookFlow').innerHTML = '';
      $('#scrollPaper').innerHTML = '<div class="scroll-flow">' + html + '</div>';
      decorateCurrentChapter();
      layoutScrollChapter(anchorSid || null, opts);
    }
    applyTsForChapter();
    if (audio.playing && audio.el && !state.seg.on) paintAudioHighlight(audio.el.currentTime || 0);
    updateReaderHeader();
    updateDrawerIfOpen();
    afterChapterAudio(opts);
  }

  /* ------------------------------------------------------------------ progress & page numbers */
  function estimateColsFor(ci, cpc) {
    if (state.chapterCols[ci]) return state.chapterCols[ci];
    return Math.max(1, Math.round((state.chapterChars[ci] || 1) / Math.max(200, cpc)));
  }
  function computePageNumbers() {
    if (!state.book) return { cur: 1, total: 1 };
    const n = state.book.chapters.length;
    const curChars = state.chapterChars[state.chapterIndex] || 1;
    const curCols = state.columns || 1;
    const cpc = curChars / curCols;
    let total = 0, before = 0, curPage = 1;
    for (let i = 0; i < n; i++) {
      const cols = estimateColsFor(i, cpc);
      total += cols;
      if (i < state.chapterIndex) before += cols;
    }
    if (state.settings.mode === 'page') {
      curPage = before + Math.min(curCols, Math.floor(state.pageIndex * state.perView) + 1);
    } else {
      const ratio = getScrollRatio();
      curPage = before + clamp(Math.round(ratio * (curCols - 1)) + 1, 1, curCols);
    }
    total = Math.max(total, curPage);
    return { cur: clamp(curPage, 1, total), total: total };
  }
  function computeProgressPct() {
    if (!state.book) return 0;
    if (state.settings.mode === 'page') {
      const pn = computePageNumbers();
      return clamp(Math.round(pn.cur / pn.total * 100), 1, 100);
    }
    const ratio = getScrollRatio();
    return clamp(Math.round(((state.chapterIndex + ratio) / state.book.chapters.length) * 100), 1, 100);
  }
  function chapterLabelOf(ch) {
    if (!ch) return '';
    return (ch.title || '') + (ch.titleKo ? ' · ' + ch.titleKo : '');
  }
  function saveProgressNow() {
    if (!state.slug || !state.book) return;
    const ch = state.book.chapters[state.chapterIndex];
    const sid = state.settings.mode === 'page' ? getAnchorSidPage() : getAnchorSidScroll();
    const pct = computeProgressPct();
    state.progress[state.slug] = {
      chapter: state.chapterIndex,
      sid: sid || null,
      scrollRatio: state.settings.mode === 'scroll' ? getScrollRatio() : 0,
      pct: pct,
      chapterLabel: chapterLabelOf(ch),
      updatedAt: Date.now()
    };
    writeLS(LS.progress, state.progress);
  }
  function saveProgressDebounced() {
    clearTimeout(state.progressTimer);
    state.progressTimer = setTimeout(saveProgressNow, 240);
  }

  /* ------------------------------------------------------------------ bookmarks */
  function bookmarkList() { return state.bookmarks[state.slug] || []; }
  function findBookmarkOnCurrentView() {
    const list = bookmarkList();
    if (!list.length) return null;
    const ci = state.chapterIndex;
    if (state.settings.mode === 'page') {
      const firstCol = state.pageIndex * state.perView;
      const lastCol = firstCol + state.perView - 1;
      for (const bm of list) {
        if (bm.chapter !== ci) continue;
        const col = columnOfSid(bm.sid);
        if (col != null && col >= firstCol && col <= lastCol) return bm;
      }
    } else {
      const sc = $('#scrollMode');
      const r = sc.getBoundingClientRect();
      const top = r.top + 24, bottom = r.bottom - 24;
      const root = $('#scrollPaper');
      for (const bm of list) {
        if (bm.chapter !== ci) continue;
        const el = root && root.querySelector('.sentence[data-sid="' + bm.sid + '"]');
        if (!el) continue;
        const er = el.getBoundingClientRect();
        if (er.bottom >= top && er.top <= bottom) return bm;
      }
    }
    return null;
  }
  function toggleBookmark() {
    if (!state.slug || !state.book) return;
    const list = state.bookmarks[state.slug] || (state.bookmarks[state.slug] = []);
    const existing = findBookmarkOnCurrentView();
    if (existing) {
      state.bookmarks[state.slug] = list.filter(b => b.id !== existing.id);
      writeLS(LS.bookmarks, state.bookmarks);
      toast('책갈피를 뺐어요');
    } else {
      const sid = state.settings.mode === 'page' ? getAnchorSidPage() : getAnchorSidScroll();
      if (!sid) { toast('이 쪽에는 책갈피를 꽂을 문장이 없어요'); return; }
      const root = currentFlowRoot();
      const el = root && root.querySelector('.sentence[data-sid="' + sid + '"]');
      const snippet = el ? el.textContent.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      const ch = state.book.chapters[state.chapterIndex];
      list.push({
        id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        chapter: state.chapterIndex,
        chapterLabel: chapterLabelOf(ch),
        sid: sid,
        snippet: snippet,
        createdAt: Date.now()
      });
      writeLS(LS.bookmarks, state.bookmarks);
      toast('이 쪽에 책갈피를 꽂았어요');
    }
    updatePageChrome();
    updateDrawerIfOpen();
  }

  /* ------------------------------------------------------------------ annotations (밑줄 & 메모) */
  function getAnnotation(sid) {
    const map = state.notes[state.slug];
    return map ? (map[sid] || null) : null;
  }
  function saveAnnotation(sid, patch) {
    if (!state.slug) return null;
    if (!state.notes[state.slug]) state.notes[state.slug] = {};
    const cur = state.notes[state.slug][sid] || {};
    const next = Object.assign({}, cur, patch, { sid: sid, updatedAt: Date.now() });
    if (!next.color && !(next.memo && String(next.memo).trim())) {
      delete state.notes[state.slug][sid];
      writeLS(LS.notes, state.notes);
      return null;
    }
    state.notes[state.slug][sid] = next;
    writeLS(LS.notes, state.notes);
    return next;
  }
  function applySentenceDecoration(el, ann) {
    if (!el) return;
    el.classList.remove('ul-gold', 'ul-rose', 'ul-sage', 'has-memo');
    if (!ann) return;
    if (ann.color) el.classList.add('ul-' + ann.color);
    if (ann.memo && String(ann.memo).trim()) el.classList.add('has-memo');
  }
  function decorateCurrentChapter() {
    const root = currentFlowRoot();
    if (!root) return;
    root.querySelectorAll('.sentence').forEach(el => el.classList.remove('ul-gold', 'ul-rose', 'ul-sage', 'has-memo'));
    const map = state.notes[state.slug] || {};
    Object.keys(map).forEach(sid => {
      const ann = map[sid];
      if (!ann || ann.chapter !== state.chapterIndex) return;
      const el = root.querySelector('.sentence[data-sid="' + sid + '"]');
      if (el) applySentenceDecoration(el, ann);
    });
  }
  function flashSentence(sid) {
    const root = currentFlowRoot();
    if (!root) return;
    const el = root.querySelector('.sentence[data-sid="' + sid + '"]');
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1900);
  }

  /* ------------------------------------------------------------------ page chrome */
  function updateReaderHeader() {
    if (!state.book || !state.bookMeta) return;
    const ch = state.book.chapters[state.chapterIndex];
    $('#readerBookTitle').textContent = state.bookMeta.titleKo || state.bookMeta.title || '';
    $('#readerChapterLabel').textContent = ch ? chapterLabelOf(ch) : '';
    $('#drawerBookTitle').textContent = state.bookMeta.titleKo || state.bookMeta.title || '';
    $('#drawerBookAuthor').textContent = (state.bookMeta.authorKo || state.bookMeta.author || '') + (state.bookMeta.year ? ' · ' + state.bookMeta.year : '');
  }
  function updatePageChrome() {
    if (!state.book) return;
    const pn = computePageNumbers();
    const html = 'p. <span class="pnum">' + pn.cur + '</span> / ' + pn.total;
    const ind = $('#pageIndicator'); if (ind) ind.innerHTML = html;
    const meter = $('#scrollMeter'); if (meter) meter.innerHTML = html;
    const prev = $('#prevBtn'), next = $('#nextBtn');
    if (prev) prev.disabled = (state.chapterIndex === 0 && state.pageIndex === 0);
    if (next) next.disabled = (state.chapterIndex === state.book.chapters.length - 1 && state.pageIndex >= state.pageCount - 1);
    const bm = findBookmarkOnCurrentView();
    const rb = $('#ribbonBtn');
    if (rb) {
      rb.setAttribute('aria-pressed', bm ? 'true' : 'false');
      rb.title = bm ? '이 쪽의 책갈피 빼기' : '이 쪽에 책갈피 꽂기';
    }
    const marker = $('#pageRibbonMarker');
    if (marker) marker.hidden = !(bm && state.settings.mode === 'page');
    const sp = $('#scrollPrevChapter'), sn = $('#scrollNextChapter');
    if (sp) sp.disabled = state.chapterIndex <= 0;
    if (sn) sn.disabled = state.chapterIndex >= state.book.chapters.length - 1;
  }

  /* ------------------------------------------------------------------ navigation */
  function goChapter(index, opts) {
    if (!state.book) return;
    opts = opts || {};
    const n = state.book.chapters.length;
    if (index < 0) { toast('첫 장이에요'); return; }
    if (index >= n) { toast('마지막 장이에요'); return; }
    state.chapterIndex = index;
    state.pageIndex = 0;
    closeWordPopup();
    closeSentenceSheet(true);
    renderChapterContent(opts.anchorSid || null, opts);
  }
  function flipPage(dir) {
    if (state.settings.mode !== 'page' || !state.book) return;
    const target = state.pageIndex + dir;
    if (target < 0) {
      if (state.chapterIndex > 0) goChapter(state.chapterIndex - 1, { to: 'last', dir: -1 });
      return;
    }
    if (target >= state.pageCount) {
      if (state.chapterIndex < state.book.chapters.length - 1) goChapter(state.chapterIndex + 1, { to: 'first', dir: 1 });
      else toast('책의 마지막 쪽이에요');
      return;
    }
    state.pageIndex = target;
    applyPageTransform();
    animateFlip(dir);
    closeWordPopup();
    closeSentenceSheet(true);
    updatePageChrome();
    saveProgressDebounced();
  }
  function jumpToLocation(ci, sid) {
    if (!state.book) return;
    ci = clamp(Number(ci) || 0, 0, state.book.chapters.length - 1);
    if (ci !== state.chapterIndex) {
      state.chapterIndex = ci; state.pageIndex = 0;
      renderChapterContent(sid, { flashSid: sid });
      return;
    }
    if (state.settings.mode === 'page') {
      const col = columnOfSid(sid);
      if (col != null) {
        const target = clamp(Math.floor(col / state.perView), 0, state.pageCount - 1);
        state.pageIndex = target;
        applyPageTransform();
        updatePageChrome();
      }
      setTimeout(() => flashSentence(sid), 180);
    } else {
      const root = $('#scrollPaper');
      const el = root && root.querySelector('.sentence[data-sid="' + sid + '"]');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => flashSentence(sid), 260);
    }
    saveProgressDebounced();
  }

  /* ------------------------------------------------------------------ word popup */
  function renderWordError(raw, err, token, wordEl) {
    const popup = $('#wordPopup');
    if (token !== state.wordToken) return;
    const msg = (err && err.code === 'network') ? '인터넷에 연결하지 못했어요. 연결을 확인한 뒤 다시 시도해 주세요.'
      : (err && err.code === 'bad_key') ? geminiError(err)
      : (err && err.code === 'rate') ? geminiError(err)
      : '뜻을 찾지 못했어요. 잠시 후 다시 탭해 보세요.';
    popup.innerHTML =
      '<button class="wp-close" aria-label="닫기">✕</button>' +
      '<div class="wp-head"><span class="wp-word">' + esc(raw) + '</span></div>' +
      '<div class="wp-error">' + esc(msg) + '</div>' +
      '<button class="soft-btn small wp-retry" id="wpRetry">다시 찾기</button>';
    popup.querySelector('.wp-close').onclick = closeWordPopup;
    popup.querySelector('#wpRetry').onclick = () => {
      popup.innerHTML = '<button class="wp-close" aria-label="닫기">✕</button><div class="wp-head"><span class="wp-word">' + esc(raw) + '</span></div><div class="wp-loading"><span class="dots"><i></i><i></i><i></i></span><span>다시 찾는 중…</span></div>';
      popup.querySelector('.wp-close').onclick = closeWordPopup;
      const sentEl = wordEl && wordEl.closest ? wordEl.closest('.sentence') : null;
      const sentence = sentEl ? sentEl.textContent.replace(/\s+/g, ' ').trim() : '';
      lookupAndRenderWord(raw, state.bookMeta.lang || 'en', sentence, ++state.wordToken, wordEl);
    };
  }
  function renderWordData(raw, data) {
    const popup = $('#wordPopup');
    const displayWord = data.word || raw;
    const showOriginal = data.original && data.original.toLowerCase() !== String(displayWord).toLowerCase();
    const pronVal = data.pronunciation || data.phonetic || '';
    const phon = pronVal ? '[' + String(pronVal).replace(/^\[|\]$/g, '') + ']' : '';
    let html = '<button class="wp-close" aria-label="닫기">✕</button>';
    html += '<div class="wp-head"><span class="wp-word">' + esc(displayWord) + '</span>' +
      (phon ? '<span class="wp-phon">' + esc(phon) + '</span>' : '') +
      (data.partOfSpeech ? '<span class="wp-pos">' + esc(data.partOfSpeech) + '</span>' : '') + '</div>';
    if (showOriginal) html += '<div class="wp-src"><span class="wp-headword">원문 · ' + esc(data.original || raw) + '</span></div>';
    if (data.meaning) html += '<div class="wp-meaning">' + esc(data.meaning) + '</div>';
    if (data.detail) html += '<div class="wp-detail">' + esc(data.detail) + '</div>';
    html += '<div class="wp-src"><span>' + esc(data.source || '') + '</span>' + (data.generic ? '<span>Gemini 키를 넣으면 더 깊게 풀어요</span>' : '') + '</div>';
    popup.innerHTML = html;
    popup.querySelector('.wp-close').onclick = closeWordPopup;
  }
  async function lookupAndRenderWord(raw, lang, sentence, token, wordEl) {
    const norm = normalizeWord(raw, lang);
    const key = dictCacheKey(norm, lang);
    let data = null;
    if (!(lang === 'ko' && !geminiReady())) data = state.dictCache[key];
    if (!data) {
      try {
        if (geminiReady()) {
          const res = await geminiWord(raw, norm, lang, sentence, state.bookMeta);
          data = {
            word: res.word || norm || raw, original: raw, phonetic: res.pronunciation, partOfSpeech: res.partOfSpeech,
            meaning: res.meaning, detail: res.detail, source: 'Gemini 문맥 풀이'
          };
          data.ts = Date.now(); state.dictCache[key] = data; trimCache(state.dictCache, 800); writeLS(LS.dict, state.dictCache);
        } else if (lang === 'ko') {
          data = koLookup(raw);
        } else {
          data = await freeLookupWord(norm, raw, lang, sentence);
          data.original = raw;
          data.ts = Date.now(); state.dictCache[key] = data; trimCache(state.dictCache, 800); writeLS(LS.dict, state.dictCache);
        }
      } catch (err) {
        if (token !== state.wordToken) return;
        renderWordError(raw, err, token, wordEl);
        return;
      }
    }
    if (token !== state.wordToken) return;
    renderWordData(raw, data);
  }
  function openWordPopup(wordEl) {
    if (!wordEl || !state.bookMeta) return;
    closeSentenceSheet(true);
    const raw = wordEl.dataset.w || wordEl.textContent || '';
    if (!raw.trim()) return;
    const lang = state.bookMeta.lang || 'en';
    const sentEl = wordEl.closest('.sentence');
    const sentence = sentEl ? sentEl.textContent.replace(/\s+/g, ' ').trim() : '';
    if (state.activeWordEl) state.activeWordEl.classList.remove('w-active');
    state.activeWordEl = wordEl;
    wordEl.classList.add('w-active');
    const popup = $('#wordPopup');
    const token = ++state.wordToken;
    state.activeWord = { raw: raw, lang: lang, token: token };
    popup.hidden = false;
    popup.innerHTML = '<button class="wp-close" aria-label="닫기">✕</button>' +
      '<div class="wp-head"><span class="wp-word">' + esc(raw) + '</span></div>' +
      '<div class="wp-loading"><span class="dots"><i></i><i></i><i></i></span><span>' + (lang === 'ko' ? '낱말을 풀어 보는 중…' : '뜻을 찾는 중…') + '</span></div>';
    popup.querySelector('.wp-close').onclick = closeWordPopup;
    lookupAndRenderWord(raw, lang, sentence, token, wordEl);
  }
  function closeWordPopup() {
    const popup = $('#wordPopup');
    if (popup) popup.hidden = true;
    if (state.activeWordEl) state.activeWordEl.classList.remove('w-active');
    state.activeWordEl = null;
    state.activeWord = null;
    state.wordToken++;
  }

  /* ------------------------------------------------------------------ sentence sheet */
  function renderKoSentenceFallback(sentence, ch, transEl, srcEl) {
    const words = sentence.match(KO_WORD_RE) || [];
    const seen = new Set();
    const entries = [];
    for (const w of words) {
      const hit = lookupKoGlossary(w);
      if (hit && !seen.has(hit.headword)) {
        seen.add(hit.headword); entries.push(hit);
        if (entries.length >= 6) break;
      }
    }
    if (srcEl) { srcEl.hidden = false; srcEl.textContent = '기본 어휘 안내'; }
    let html = '';
    if (entries.length) {
      html += '<div class="sheet-labelled"><b>옛말·어휘 풀이</b><br>' + entries.map(h =>
        '<b>' + esc(h.headword) + '</b>' + (h.entry.pos ? ' (' + esc(h.entry.pos) + ')' : '') + ' — ' + esc(h.entry.meaning) +
        (h.entry.detail ? '<br><span style="opacity:.8">' + esc(h.entry.detail) + '</span>' : '')
      ).join('<br>') + '</div>';
    } else {
      html += '<div class="sheet-labelled">이 문장에는 낯선 옛말이 없어요. 소리 내어 천천히 읽어 보세요.</div>';
    }
    const note = koWorkNotes()[ch.title] || '';
    if (note) html += '<div class="sheet-note"><b>작품 산책</b><br>' + esc(note) + '</div>';
    html += '<div class="sheet-hintline">Gemini 키를 입력하면 문장마다 현대어 풀이와 감상 해설을 보여 드려요.</div>';
    transEl.innerHTML = html;
  }
  function renderInterpretation(data, lang, transEl, srcEl) {
    if (srcEl) { srcEl.hidden = !data.source; srcEl.textContent = data.source || ''; }
    let html = '';
    if (lang === 'ko') {
      if (data.translation) html += '<div class="sheet-trans-text">' + esc(data.translation) + '</div>';
      if (data.note) html += '<div class="sheet-note"><b>감상 해설</b><br>' + esc(data.note) + '</div>';
    } else {
      html += '<div class="sheet-trans-text">' + esc(data.translation || '') + '</div>';
      if (data.note) html += '<div class="sheet-note">' + esc(data.note) + '</div>';
      if (!geminiReady()) html += '<div class="sheet-hintline">Gemini 키를 넣으면 문맥과 문체를 살린 문학적 해석으로 볼 수 있어요.</div>';
    }
    transEl.innerHTML = html || '<div class="sheet-labelled">해석을 준비하지 못했어요.</div>';
  }
  function renderInterpretationError(err, retry, transEl, srcEl, lang, sentence, ch) {
    if (lang === 'ko') {
      renderKoSentenceFallback(sentence, ch, transEl, srcEl);
      const hint = document.createElement('div');
      hint.className = 'sheet-hintline';
      hint.textContent = 'Gemini에 연결하지 못해 기본 어휘 안내를 보여 드려요. (' + geminiError(err) + ')';
      transEl.appendChild(hint);
      return;
    }
    const msg = (err && (err.code === 'bad_key' || err.code === 'rate' || err.code === 'network')) ? geminiError(err) : '해석을 불러오지 못했어요. 연결을 확인한 뒤 다시 시도해 주세요.';
    if (srcEl) srcEl.hidden = true;
    transEl.innerHTML = '<div class="sheet-error">' + esc(msg) + '</div><button class="soft-btn small wp-retry" id="sheetRetry">다시 해석하기</button>';
    const btn = $('#sheetRetry');
    if (btn) btn.onclick = retry;
  }
  async function loadInterpretation(sentence, lang, ci, token) {
    const transEl = $('#sheetTrans'), srcEl = $('#sheetSrc');
    const ch = state.book.chapters[ci], meta = state.bookMeta;
    if (lang === 'ko' && !geminiReady()) {
      renderKoSentenceFallback(sentence, ch, transEl, srcEl);
      return;
    }
    const key = sentCacheKey(sentence, lang);
    const cached = state.sentCache[key];
    if (cached) { renderInterpretation(cached, lang, transEl, srcEl); return; }
    try {
      let data;
      if (geminiReady()) {
        data = await geminiSentence(sentence, lang, meta, ch);
        data.source = lang === 'ko' ? 'Gemini 문맥 해설' : 'Gemini 문학 번역';
      } else {
        const tr = await translateAny(sentence, lang, 'ko');
        data = { translation: tr.text, source: tr.source };
      }
      if (token !== state.sheetToken) return;
      data.ts = Date.now();
      state.sentCache[key] = data; trimCache(state.sentCache, 600); writeLS(LS.sent, state.sentCache);
      renderInterpretation(data, lang, transEl, srcEl);
    } catch (err) {
      if (token !== state.sheetToken) return;
      renderInterpretationError(err, () => {
        $('#sheetTrans').innerHTML = '<div class="wp-loading"><span class="dots"><i></i><i></i><i></i></span><span>다시 옮기는 중…</span></div>';
        $('#sheetSrc').hidden = true;
        loadInterpretation(sentence, lang, ci, token);
      }, transEl, srcEl, lang, sentence, ch);
    }
  }
  function openSentenceSheet(sentEl) {
    if (!sentEl || !state.book) return;
    closeWordPopup();
    const sid = sentEl.dataset.sid;
    const sentence = sentEl.textContent.replace(/\s+/g, ' ').trim();
    const ci = state.chapterIndex;
    const ch = state.book.chapters[ci];
    const lang = state.bookMeta.lang || 'en';
    state.activeSentence = { el: sentEl, sid: sid, text: sentence, chapter: ci };
    const token = ++state.sheetToken;
    // 원음을 듣고 있었으면 잠깐 멈춰 두고, 시트의 '문장 듣기'를 누르면 그 문장 구간만 들려준다
    if (audio.playing && !state.seg.on) audioPause();
    const tsIdx = tsIndexForSid(sid);
    state.sheetTs = tsIdx;
    const ann = getAnnotation(sid) || {};
    const chapterLabel = chapterLabelOf(ch);
    const sheet = $('#sentenceSheet');
    // 쓸어 내리기 드래그가 남긴 모양을 지우고 새 시트로 연다 (올라오는 애니메이션도 다시)
    sheet.style.transform = '';
    sheet.style.animation = '';
    sheet.classList.remove('is-dragging', 'is-snapping');
    sheet.scrollTop = 0;
    const back = $('#sheetBackdrop');
    if (back) { back.style.opacity = ''; back.classList.remove('is-dragging', 'is-snapping'); }
    sheet.innerHTML =
      '<div class="sheet-grip"></div>' +
      '<div class="sheet-head"><div class="sheet-kicker">문장 주석 <span class="sk-chap">' + esc(chapterLabel) + '</span></div><button class="sheet-close" id="sheetClose" aria-label="닫기">✕</button></div>' +
      '<blockquote class="sheet-sentence">' + esc(sentence) + '</blockquote>' +
      '<div class="sheet-trans-head"><div class="sheet-sec-label">' + (lang === 'ko' ? '현대어 풀이 · 감상' : '해석 보기') + '</div><span class="src-badge" id="sheetSrc" hidden></span></div>' +
      '<div class="sheet-trans" id="sheetTrans"><div class="wp-loading"><span class="dots"><i></i><i></i><i></i></span><span>' + (lang === 'ko' ? '문장을 풀어 보는 중…' : '문학적으로 옮기는 중…') + '</span></div></div>' +
      (tsIdx >= 0
        ? '<div class="sheet-audio-row">' +
            '<button type="button" class="sheet-audio-btn is-primary" id="sheetPlayFrom" aria-label="여기부터 이어 듣기"><svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8.4 5.4v13.2L18.6 12z"/></svg><span>여기부터 이어 듣기</span></button>' +
            '<button type="button" class="sheet-audio-btn" id="sheetSpeak" aria-label="문장 듣기"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.6v4.8h3.3L11.6 18V6L7.3 9.6H4z" fill="currentColor" stroke="none"/><path d="M14.8 9.2a4 4 0 0 1 0 5.6"/><path d="M17.3 6.8a7.4 7.4 0 0 1 0 10.4"/></svg><span>문장 듣기</span></button>' +
          '</div>'
        : '') +
      '<div class="sheet-divider"></div>' +
      '<div class="annot-row"><span class="annot-label">밑줄 긋기</span><div class="swatches">' +
      '<button class="swatch sw-gold' + (ann.color === 'gold' ? ' on' : '') + '" data-color="gold" aria-label="금빛 밑줄"></button>' +
      '<button class="swatch sw-rose' + (ann.color === 'rose' ? ' on' : '') + '" data-color="rose" aria-label="장미빛 밑줄"></button>' +
      '<button class="swatch sw-sage' + (ann.color === 'sage' ? ' on' : '') + '" data-color="sage" aria-label="초록빛 밑줄"></button>' +
      '</div><button class="swatch-clear" id="swatchClear"' + (ann.color ? '' : ' hidden') + '>밑줄 지우기</button></div>' +
      '<div class="memo-wrap"><div class="annot-row" style="margin-top:12px"><span class="annot-label">메모 남기기</span><span class="memo-state" id="memoHint">' + (ann.memo ? '저장된 메모가 있어요' : '') + '</span></div>' +
      '<textarea class="memo-input" id="memoInput" placeholder="이 문장에 대한 생각을 남겨 보세요">' + esc(ann.memo || '') + '</textarea>' +
      '<div class="memo-actions"><span class="memo-state">조용히 적어 두면 이 기기에만 남아요</span><button class="soft-btn primary small" id="memoSave">메모 저장</button></div></div>';
    sheet.hidden = false;
    $('#sheetBackdrop').hidden = false;
    $('#sheetClose').onclick = () => closeSentenceSheet();
    const speakBtn = $('#sheetSpeak');
    if (speakBtn) { speakBtn.onclick = toggleSheetSpeak; paintSheetAudioButtons(); }
    const fromBtn = $('#sheetPlayFrom');
    if (fromBtn) fromBtn.onclick = playFromSheet;

    sheet.querySelectorAll('.swatch').forEach(btn => {
      btn.addEventListener('click', () => {
        const color = btn.dataset.color;
        const cur = getAnnotation(sid) || {};
        const nextColor = cur.color === color ? null : color;
        saveAnnotation(sid, Object.assign({
          chapter: cur.chapter == null ? ci : cur.chapter,
          chapterTitle: cur.chapterTitle || chapterLabel,
          sentence: cur.sentence || sentence,
          color: nextColor,
          memo: cur.memo || ''
        }));
        const now = getAnnotation(sid) || {};
        sheet.querySelectorAll('.swatch').forEach(b => b.classList.toggle('on', b.dataset.color === now.color));
        const clr = $('#swatchClear'); if (clr) clr.hidden = !now.color;
        if (state.activeSentence && state.activeSentence.el) applySentenceDecoration(state.activeSentence.el, now);
        updateDrawerIfOpen();
      });
    });
    $('#swatchClear').onclick = () => {
      const cur = getAnnotation(sid) || {};
      saveAnnotation(sid, Object.assign({}, cur, {
        chapter: cur.chapter == null ? ci : cur.chapter, chapterTitle: cur.chapterTitle || chapterLabel,
        sentence: cur.sentence || sentence, color: null
      }));
      const now = getAnnotation(sid) || {};
      sheet.querySelectorAll('.swatch').forEach(b => b.classList.remove('on'));
      $('#swatchClear').hidden = true;
      if (state.activeSentence && state.activeSentence.el) applySentenceDecoration(state.activeSentence.el, now);
      updateDrawerIfOpen();
    };
    $('#memoSave').onclick = () => {
      const val = $('#memoInput').value.trim();
      const cur = getAnnotation(sid) || {};
      saveAnnotation(sid, Object.assign({
        chapter: cur.chapter == null ? ci : cur.chapter, chapterTitle: cur.chapterTitle || chapterLabel,
        sentence: cur.sentence || sentence, color: cur.color || null, memo: val
      }));
      const now = getAnnotation(sid) || {};
      if (state.activeSentence && state.activeSentence.el) applySentenceDecoration(state.activeSentence.el, now);
      const hint = $('#memoHint');
      if (hint) { hint.textContent = val ? '메모를 저장했어요' : '메모를 비웠어요'; hint.classList.add('saved'); setTimeout(() => { if (hint) hint.classList.remove('saved'); }, 1700); }
      updateDrawerIfOpen();
    };
    loadInterpretation(sentence, lang, ci, token);
  }
  function closeSentenceSheet(silent) {
    const sheet = $('#sentenceSheet');
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    sheet.style.transform = '';
    sheet.style.animation = '';
    sheet.classList.remove('is-dragging', 'is-snapping');
    const back = $('#sheetBackdrop');
    if (back) {
      back.hidden = true;
      back.style.opacity = '';
      back.classList.remove('is-dragging', 'is-snapping');
    }
    if (state.seg.on) stopAudioSegment(false);
    state.sheetTs = -1;
    state.activeSentence = null;
    state.sheetToken++;
    if (!silent) { /* nothing extra */ }
  }

  /* ------------------------------------------------------------------ drawer (TOC · bookmarks · notes) */
  function drawerEmpty(icon, text) {
    return '<div class="drawer-empty"><div class="de-ic">' + icon + '</div>' + text + '</div>';
  }
  function renderDrawer() {
    if (!state.book) return;
    const tabs = $$('.drawer-tab');
    const bmCount = bookmarkList().length;
    const noteCount = Object.keys(state.notes[state.slug] || {}).length;
    tabs.forEach(t => {
      t.classList.toggle('active', t.dataset.tab === state.drawerTab);
      if (t.dataset.tab === 'bookmarks') t.innerHTML = '책갈피<span class="cnt">' + bmCount + '</span>';
      else if (t.dataset.tab === 'notes') t.innerHTML = '밑줄·메모<span class="cnt">' + noteCount + '</span>';
      else t.textContent = '목차';
    });
    const body = $('#drawerBody');
    if (state.drawerTab === 'toc') {
      let html = '';
      let lastPart = null;
      const lang = state.bookMeta.lang || 'en';
      state.book.chapters.forEach((c, i) => {
        const partKey = c.partTitle ? (c.part || c.partTitle) : null;
        if (partKey && partKey !== lastPart) {
          lastPart = partKey;
          const plabel = lang === 'ko' ? (c.partKo || c.partTitle) : [c.partKo, c.partTitle].filter(Boolean).join(' · ');
          html += '<div class="toc-part">' + esc(plabel) + '</div>';
        }
        const num = (c.num != null) ? c.num : (i + 1);
        html += '<button class="toc-item' + (i === state.chapterIndex ? ' active' : '') + '" data-ci="' + i + '">' +
          '<span class="toc-num">' + esc(String(num)) + '</span>' +
          '<span class="toc-text"><span class="toc-title">' + esc(c.title || '') + '</span>' +
          (c.titleKo ? '<span class="toc-sub">' + esc(c.titleKo) + '</span>' : '') + '</span>' +
          (i === state.chapterIndex ? '<span class="toc-cur-dot"></span>' : '') + '</button>';
      });
      body.innerHTML = html;
    } else if (state.drawerTab === 'bookmarks') {
      const list = bookmarkList().slice().sort((a, b) => b.createdAt - a.createdAt);
      if (!list.length) {
        body.innerHTML = drawerEmpty('❧', '아직 꽂아 둔 책갈피가 없어요.<br>읽다가 오른쪽 위 리본을 누르면<br>이 쪽에 실크 책갈피가 걸립니다.');
      } else {
        body.innerHTML = list.map(bm =>
          '<div class="list-item" data-bm-id="' + esc(bm.id) + '" data-ch="' + bm.chapter + '" data-sid="' + esc(bm.sid) + '">' +
          '<div class="li-main"><div class="li-label">' + (bm.chapter === state.chapterIndex ? '지금 읽는 장' : '책갈피') + ' · ' + esc(bm.chapterLabel || '') + '</div>' +
          '<div class="li-snippet">' + esc(bm.snippet || '') + '</div>' +
          '<div class="li-time">' + esc(timeAgo(bm.createdAt)) + '</div></div>' +
          '<button class="li-del" data-del-bm="' + esc(bm.id) + '" aria-label="책갈피 빼기">✕</button></div>'
        ).join('');
      }
    } else {
      const list = Object.keys(state.notes[state.slug] || {}).map(k => state.notes[state.slug][k]).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (!list.length) {
        body.innerHTML = drawerEmpty('✎', '아직 남긴 밑줄이나 메모가 없어요.<br>문장을 길게 누르면 해석과 함께<br>밑줄과 메모를 남길 수 있어요.');
      } else {
        body.innerHTML = list.map(n =>
          '<div class="list-item" data-note-sid="' + esc(n.sid) + '" data-ch="' + n.chapter + '">' +
          '<div class="li-main"><div class="li-label">' + (n.color ? '<span class="ul-dot ' + esc(n.color) + '"></span>' : '') + esc(n.chapterTitle || '') + '</div>' +
          '<div class="li-snippet">' + esc(n.sentence || '') + '</div>' +
          (n.memo ? '<div class="li-memo">' + esc(n.memo) + '</div>' : '') +
          '<div class="li-time">' + esc(timeAgo(n.updatedAt)) + '</div></div>' +
          '<button class="li-del" data-del-note="' + esc(n.sid) + '" aria-label="밑줄·메모 지우기">✕</button></div>'
        ).join('');
      }
    }
  }
  function openDrawer(tab) {
    if (!state.book) return;
    if (tab) state.drawerTab = tab;
    renderDrawer();
    $('#drawerBackdrop').hidden = false;
    $('#drawer').hidden = false;
  }
  function closeDrawer() {
    const d = $('#drawer');
    if (!d) return;
    d.hidden = true;
    $('#drawerBackdrop').hidden = true;
  }
  function updateDrawerIfOpen() {
    const d = $('#drawer');
    if (d && !d.hidden) renderDrawer();
  }

  /* ------------------------------------------------------------------ settings modal */
  function reflowNow() {
    if (!state.book || $('#readerView').hidden) return;
    if (state.settings.mode === 'page') {
      const anchor = getAnchorSidPage();
      layoutPageChapter(anchor, {});
    } else {
      applyMetrics(computeMetrics());
      updatePageChrome();
    }
  }
  function setReadingMode(mode) {
    if (!state.book || state.settings.mode === mode) return;
    let anchor = null, ratio = 0;
    if (state.settings.mode === 'page') anchor = getAnchorSidPage();
    else { anchor = getAnchorSidScroll(); ratio = getScrollRatio(); }
    state.settings.mode = mode;
    writeLS(LS.settings, state.settings);
    closeWordPopup(); closeSentenceSheet(true);
    renderChapterContent(anchor, { scrollRatio: ratio });
  }
  function renderSettingsModal() {
    const modal = $('#settingsModal');
    const s = state.settings;
    const mobile = isMobileWidth();
    const resolvedDouble = resolvePerView() === 2;
    const activeSpread = s.spread === 'auto' ? (resolvedDouble ? 'double' : 'single') : s.spread;
    const gReady = geminiReady();
    modal.innerHTML =
      '<div class="set-head"><h2>읽기 설정</h2><button class="icon-close" id="setClose" aria-label="닫기">✕</button></div>' +
      '<div class="set-group"><div class="set-label">읽기 테마</div><div class="theme-grid">' +
      '<button class="theme-opt' + (s.theme === 'paper' ? ' active' : '') + '" data-set-theme="paper"><span class="theme-swatch ts-paper"></span>종이</button>' +
      '<button class="theme-opt' + (s.theme === 'sepia' ? ' active' : '') + '" data-set-theme="sepia"><span class="theme-swatch ts-sepia"></span>미색</button>' +
      '<button class="theme-opt' + (s.theme === 'night' ? ' active' : '') + '" data-set-theme="night"><span class="theme-swatch ts-night"></span>야간</button>' +
      '</div></div>' +
      '<div class="set-group"><div class="set-label">글자 크기 <span class="set-hint">15 – 26 px</span></div>' +
      '<div class="font-row"><button class="font-btn" id="fontMinus" aria-label="글자 작게">A−</button><span class="font-val" id="fontVal">' + s.fontSize + ' px</span><button class="font-btn" id="fontPlus" aria-label="글자 크게">A+</button></div></div>' +
      '<div class="set-group"><div class="set-label">줄간격</div><div class="seg" id="lineSeg">' +
      '<button data-line="1.6"' + (s.lineHeight === 1.6 ? ' class="active"' : '') + '>좁게</button>' +
      '<button data-line="1.8"' + (s.lineHeight === 1.8 ? ' class="active"' : '') + '>보통</button>' +
      '<button data-line="2"' + (s.lineHeight === 2 ? ' class="active"' : '') + '>넓게</button></div></div>' +
      '<div class="set-group"><div class="set-label">읽기 방식</div><div class="seg" id="modeSeg">' +
      '<button data-mode="page"' + (s.mode === 'page' ? ' class="active"' : '') + '>페이지 넘김</button>' +
      '<button data-mode="scroll"' + (s.mode === 'scroll' ? ' class="active"' : '') + '>세로 스크롤</button></div></div>' +
      '<div class="set-group"><div class="set-label">펼침면 <span class="set-hint">' + (mobile ? '넓은 화면에서 선택할 수 있어요' : '데스크톱') + '</span></div><div class="seg" id="spreadSeg">' +
      '<button data-spread="single"' + (activeSpread === 'single' ? ' class="active"' : '') + '>한 쪽</button>' +
      '<button data-spread="double"' + (activeSpread === 'double' ? ' class="active"' : '') + (mobile ? ' disabled' : '') + '>두 쪽 펼침</button></div></div>' +
      '<div class="set-group gemini-group"><div class="set-label">Gemini 번역 <span class="gem-status' + (gReady ? ' on' : '') + '" id="gemStatus">' + (gReady ? '연결됨' : '키 없음 · 무료 번역') + '</span></div>' +
      '<div class="gem-row"><input id="geminiKeyInput" type="password" autocomplete="off" spellcheck="false" placeholder="' + (gReady ? '바꾸려면 새 키를 붙여 넣어요' : 'AIza… 또는 AQ.…') + '">' +
      '<button class="soft-btn primary" id="geminiSave">저장</button></div>' +
      '<p class="gem-note">키를 넣으면 문맥을 살린 문학적 번역과 단어 풀이를 받아요. 키는 이 기기에만 저장되고 Google 요청 외에는 어디로도 보내지 않아요.</p>' +
      '<p class="gem-msg" id="geminiMsg"></p>' +
      (gReady ? '<div class="gem-clear-row"><button class="link-btn" id="geminiClear">저장된 키 지우기</button></div>' : '') +
      '</div>';
    $('#setClose').onclick = closeSettings;
    $$('.theme-opt', modal).forEach(btn => btn.addEventListener('click', () => {
      state.settings.theme = btn.dataset.setTheme;
      writeLS(LS.settings, state.settings);
      applyTheme();
      $$('.theme-opt', modal).forEach(b => b.classList.toggle('active', b === btn));
    }));
    const changeFont = (delta) => {
      state.settings.fontSize = clamp(state.settings.fontSize + delta, 15, 26);
      writeLS(LS.settings, state.settings);
      $('#fontVal').textContent = state.settings.fontSize + ' px';
      applyFontVars();
      reflowNow();
    };
    $('#fontMinus').onclick = () => changeFont(-1);
    $('#fontPlus').onclick = () => changeFont(1);
    $$('#lineSeg button', modal).forEach(btn => btn.addEventListener('click', () => {
      state.settings.lineHeight = Number(btn.dataset.line);
      writeLS(LS.settings, state.settings);
      $$('#lineSeg button', modal).forEach(b => b.classList.toggle('active', b === btn));
      applyFontVars();
      reflowNow();
    }));
    $$('#modeSeg button', modal).forEach(btn => btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (state.settings.mode === mode) return;
      setReadingMode(mode);
      $$('#modeSeg button', modal).forEach(b => b.classList.toggle('active', b === btn));
    }));
    $$('#spreadSeg button', modal).forEach(btn => btn.addEventListener('click', () => {
      if (btn.disabled) return;
      state.settings.spread = btn.dataset.spread;
      writeLS(LS.settings, state.settings);
      $$('#spreadSeg button', modal).forEach(b => b.classList.toggle('active', b === btn));
      reflowNow();
    }));
    $('#geminiSave').onclick = () => {
      const input = $('#geminiKeyInput');
      const val = cleanKey(input.value);
      const msgEl = $('#geminiMsg');
      const problem = geminiKeyProblem(val);
      if (problem === 'empty') {
        msgEl.textContent = gReady ? '새 키를 입력하거나, 아래의 ‘저장된 키 지우기’를 눌러 주세요.' : '키를 입력해 주세요.';
        msgEl.classList.add('err'); return;
      }
      if (problem === 'space') { msgEl.textContent = '키에 공백이 섞여 있어요 — 복사한 키 전체를 다시 확인해 주세요.'; msgEl.classList.add('err'); return; }
      if (problem === 'short') { msgEl.textContent = '키가 너무 짧아요 — AIza… 나 AQ.… 로 시작하는 키 전체를 붙여 넣어 주세요.'; msgEl.classList.add('err'); return; }
      state.settings.gemini.key = val;
      if (!state.settings.gemini.model) state.settings.gemini.model = GEMINI_DEFAULT_MODEL;
      writeLS(LS.settings, state.settings);
      renderSettingsModal();
      const m2 = $('#geminiMsg');
      if (m2) { m2.classList.remove('err'); m2.textContent = '저장했어요. 이제 단어와 문장을 문맥에 맞게 문학적으로 풀어 드려요.'; }
    };
    const clearBtn = $('#geminiClear');
    if (clearBtn) clearBtn.onclick = () => {
      state.settings.gemini.key = '';
      writeLS(LS.settings, state.settings);
      renderSettingsModal();
      const m2 = $('#geminiMsg');
      if (m2) { m2.classList.remove('err'); m2.textContent = '키를 지웠어요. 기본 번역과 어휘 안내로 동작해요.'; }
    };
  }
  function openSettings() {
    state.settingsOpen = true;
    renderSettingsModal();
    $('#settingsModal').hidden = false;
    $('#settingsBackdrop').hidden = false;
  }
  function closeSettings() {
    state.settingsOpen = false;
    const m = $('#settingsModal'); if (m) m.hidden = true;
    const b = $('#settingsBackdrop'); if (b) b.hidden = true;
  }

  /* ------------------------------------------------------------------ toast */
  function toast(text) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    el.style.animation = 'none';
    void el.offsetWidth;
    el.style.animation = '';
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.hidden = true; }, 1900);
  }

  /* ------------------------------------------------------------------ shelf */
  function bookCardHtml(book) {
    const prog = state.progress[book.id];
    const pct = prog ? clamp(Math.round(prog.pct || 0), 0, 100) : 0;
    let badge = '';
    if (book.lang === 'fr') badge = '<span class="lang-badge"><span class="flag">🇫🇷</span> 프랑스어<span class="badge-qual"> 원문</span></span>';
    else if (book.lang === 'ko') badge = '<span class="lang-badge"><span class="flag">🇰🇷</span> 한국어<span class="badge-qual"> 원문</span></span>';
    const origText = (book.title && book.title !== book.titleKo) ? book.title : (book.titleEn || '');
    const hasAudio = !!(state.audioData && state.audioData[book.id]);
    const audioMark = hasAudio
      ? '<span class="audio-mark" title="원음 있음" aria-label="원음 있음"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14.5v-2.5a8 8 0 0 1 16 0v2.5"/><rect x="2.8" y="14" width="4.2" height="6.4" rx="1.8" fill="currentColor" stroke="none"/><rect x="17" y="14" width="4.2" height="6.4" rx="1.8" fill="currentColor" stroke="none"/></svg></span>'
      : '';
    return '<article class="book-card' + (pct > 0 ? ' has-progress' : '') + '" data-slug="' + esc(book.id) + '" tabindex="0" role="button" aria-label="' + esc(book.titleKo) + ' 열기">' +
      '<div class="cover-wrap">' + audioMark +
      '<div class="book-3d">' +
      '<img class="cover-img" src="' + esc(book.cover) + '" alt="' + esc(book.titleKo) + ' 표지" loading="lazy">' +
      '<span class="cover-glint"></span>' +
      '</div>' +
      '<span class="progress-ribbon">' + (pct > 0 ? pct + '%' : '새 책') + '</span>' +
      '</div>' +
      '<div class="book-meta">' +
      '<h3 class="book-title-ko">' + esc(book.titleKo) + '</h3>' +
      '<p class="book-title-orig"' + (origText ? '' : ' aria-hidden="true"') + '>' + esc(origText) + '</p>' +
      '<p class="book-author"><span class="book-author-name">' + esc(book.authorKo || book.author) + '</span>' + badge + '</p>' +
      '<p class="book-blurb">' + esc(book.blurb || '') + '</p>' +
      '<div class="book-progress"><div class="bar"><i style="width:' + pct + '%"></i></div><span class="pct' + (pct > 0 ? ' read' : '') + '">' + (pct > 0 ? pct + '% 읽음' : '아직 읽지 않음') + '</span></div>' +
      '</div></article>';
  }
  function shelfColsFor(n) {
    const w = window.innerWidth;
    const maxC = w <= 480 ? 2 : w <= 760 ? 3 : w <= 1040 ? 4 : 5;
    const m = Math.min(maxC, Math.max(1, n));
    if (m <= 2) return m;
    for (let c = m; c >= 2; c--) {
      const rem = n % c;
      if (rem === 0 || rem >= c - 1) return c;
    }
    return m;
  }
  function renderGenreTabs() {
    const nav = $('#genreTabs');
    if (!nav || !state.catalog) return;
    const genres = state.catalog.genres || [{ id: 'all', label: '전체' }];
    const counts = {};
    state.catalog.books.forEach(b => { counts[b.genre] = (counts[b.genre] || 0) + 1; });
    counts.all = state.catalog.books.length;
    nav.innerHTML = genres.map(g =>
      '<button class="genre-tab' + (g.id === state.genre ? ' active' : '') + '" data-genre="' + esc(g.id) + '" role="tab" aria-selected="' + (g.id === state.genre) + '">' + esc(g.label) + '<span class="tab-n">' + (counts[g.id] || 0) + '</span></button>'
    ).join('');
    $$('.genre-tab', nav).forEach(btn => btn.addEventListener('click', () => {
      if (state.genre === btn.dataset.genre) return;
      state.genre = btn.dataset.genre;
      renderGenreTabs();
      renderShelfRows();
    }));
  }
  function renderContinueBanner() {
    const banner = $('#continueBanner');
    if (!banner || !state.catalog) return;
    const items = Object.keys(state.progress).map(slug => ({ slug: slug, p: state.progress[slug], book: state.catalog.books.find(b => b.id === slug) }))
      .filter(x => x.book && x.p && x.p.updatedAt);
    if (!items.length) { banner.hidden = true; banner.innerHTML = ''; return; }
    items.sort((a, b) => b.p.updatedAt - a.p.updatedAt);
    const top = items[0];
    const pct = clamp(Math.round(top.p.pct || 0), 0, 100);
    const chLabel = top.p.chapterLabel ? top.p.chapterLabel : '';
    banner.innerHTML = '<button class="continue-card" id="continueBtn" aria-label="이어서 읽기">' +
      '<img class="continue-thumb" src="' + esc(top.book.cover) + '" alt="">' +
      '<div class="continue-main"><div class="continue-eyebrow">이어서 읽기</div>' +
      '<div class="continue-title">《' + esc(top.book.titleKo) + '》' + (top.book.title !== top.book.titleKo ? '<em>' + esc(top.book.title) + '</em>' : '') + '</div>' +
      '<div class="continue-sub">' + (chLabel ? esc(chLabel) + ' · ' : '') + pct + '% 읽는 중</div></div>' +
      '<div class="continue-side"><span class="continue-pct">' + pct + '%</span><span class="continue-arrow"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5.5 15.5 12 9 18.5"/></svg></span></div>' +
      '</button>';
    banner.hidden = false;
    $('#continueBtn').addEventListener('click', () => openBook(top.slug));
  }
  function renderShelfRows() {
    const wrap = $('#shelfRows');
    if (!wrap || !state.catalog) return;
    const books = state.catalog.books.filter(b => state.genre === 'all' || b.genre === state.genre).sort((a, b) => (a.order || 0) - (b.order || 0));
    if (!books.length) { wrap.innerHTML = '<div class="shelf-empty">이 장르의 책을 준비하고 있어요.</div>'; return; }
    const cols = shelfColsFor(books.length);
    let html = '';
    for (let i = 0; i < books.length; i += cols) {
      const row = books.slice(i, i + cols);
      html += '<div class="shelf-row" style="--n:' + cols + '">' + row.map(bookCardHtml).join('') + '</div>';
    }
    wrap.innerHTML = html;
    $$('.book-card', wrap).forEach(card => {
      card.addEventListener('click', () => openBook(card.dataset.slug));
      card.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openBook(card.dataset.slug); } });
    });
  }
  function renderShelf() {
    renderGenreTabs();
    renderContinueBanner();
    renderShelfRows();
  }

  /* ------------------------------------------------------------------ original audio (LibriVox) */
  const AUDIO_RATES = [1, 1.2, 0.7, 0.85];
  const audio = {
    data: null,              // books/audio.json → books
    entry: null,             // 지금 연 책의 원음 정보
    el: null,
    track: -1,               // 지금 장에 해당하는 트랙(섹션) 번호
    loadedUrl: '',
    dur: 0,
    playing: false,
    wantPlay: false,         // 장이 바뀌거나 자동으로 넘어갈 때 이어서 재생할지
    pendingSeek: null,
    dragging: false,
    lastSave: 0,
    store: (function () {
      const s = readLS(LS.audio, null) || {};
      return { rate: AUDIO_RATES.indexOf(Number(s.rate)) >= 0 ? Number(s.rate) : 1, books: s.books || {} };
    })()
  };

  function fmtAudioTime(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function fmtAudioRate(r) { return (r === 1 ? '1' : String(r)) + '×'; }

  function audioEntryFor() { return (audio.data && state.slug) ? (audio.data[state.slug] || null) : null; }
  function audioTrackForChapter(entry, ci) {
    if (!entry || !entry.tracks) return -1;
    for (let i = 0; i < entry.tracks.length; i++) {
      if ((entry.tracks[i].chapters || []).indexOf(ci) >= 0) return i;
    }
    return -1;
  }
  function audioTrackUrl(ti) {
    return (audio.entry && ti >= 0 && audio.entry.tracks[ti]) ? audio.entry.tracks[ti].url : '';
  }
  function ensureAudioEl() {
    if (audio.el) return audio.el;
    const el = new Audio();
    el.preload = 'metadata';
    el.addEventListener('loadedmetadata', () => {
      if (isFinite(el.duration) && el.duration > 0 && !audio.dur) audio.dur = el.duration;
      applyPendingAudioSeek();
      paintAudioTime();
    });
    el.addEventListener('canplay', () => { applyPendingAudioSeek(); });
    el.addEventListener('playing', () => {
      applyPendingAudioSeek();
      audio.playing = true; paintAudioUI();
      if (!state.seg.on && state.tsSentences) paintAudioHighlight(el.currentTime || 0);
    });
    el.addEventListener('play', () => { if (!state.seg.on) { audio.playing = true; audio.lastSave = 0; paintAudioUI(); saveAudioPos(true); } });
    el.addEventListener('pause', () => {
      if (state.seg.on) return;
      if (audio.playing) saveAudioPos(true);
      audio.playing = false;
      paintAudioUI();
    });
    el.addEventListener('timeupdate', () => {
      if (state.seg.on) return;
      if (!audio.dragging) paintAudioTime();
      if (audio.playing) {
        saveAudioPos(false);
        if (state.tsSentences) paintAudioHighlight(el.currentTime || 0);
      }
    });
    el.addEventListener('seeked', () => {
      if (!state.seg.on && state.tsSentences && audio.playing) paintAudioHighlight(el.currentTime || 0);
    });
    el.addEventListener('ended', onAudioEnded);
    el.addEventListener('error', () => {
      if (audio.wantPlay || audio.playing) {
        audio.wantPlay = false; audio.playing = false; paintAudioUI();
        toast('원음을 불러오지 못했어요. 연결을 확인해 주세요.');
      }
    });
    audio.el = el;
    return el;
  }
  function applyAudioRate() {
    const r = audio.store.rate;
    if (audio.el) {
      audio.el.preservesPitch = true;
      if ('mozPreservesPitch' in audio.el) audio.el.mozPreservesPitch = true;
      if ('webkitPreservesPitch' in audio.el) audio.el.webkitPreservesPitch = true;
      audio.el.playbackRate = r;
      audio.el.defaultPlaybackRate = r;
    }
    const rate = $('#abRate');
    if (rate) rate.textContent = fmtAudioRate(r);
  }
  function cycleAudioRate() {
    const i = AUDIO_RATES.indexOf(audio.store.rate);
    audio.store.rate = AUDIO_RATES[(i + 1) % AUDIO_RATES.length];
    writeLS(LS.audio, audio.store);
    applyAudioRate();
  }
  function paintAudioUI() {
    const bar = $('#audioBar');
    if (!bar) return;
    bar.classList.toggle('is-playing', !!audio.playing);
    const btn = $('#abPlay');
    if (btn) {
      btn.setAttribute('aria-pressed', audio.playing ? 'true' : 'false');
      btn.setAttribute('aria-label', audio.playing ? '일시정지' : '재생');
      btn.title = audio.playing ? '일시정지' : '재생';
    }
  }
  function paintAudioTime(curOverride) {
    const timeEl = $('#abTime'), seek = $('#abSeek');
    if (!timeEl) return;
    const loaded = audio.el && audio.track >= 0 && audio.loadedUrl === audioTrackUrl(audio.track);
    const cur = curOverride != null ? curOverride : (loaded ? (audio.el.currentTime || 0) : 0);
    const dur = audio.dur || (audio.entry && audio.track >= 0 ? audio.entry.tracks[audio.track].dur : 0) || 0;
    timeEl.textContent = fmtAudioTime(cur) + ' / ' + fmtAudioTime(dur);
    if (seek && !audio.dragging) {
      const v = dur > 0 ? clamp(cur / dur, 0, 1) : 0;
      seek.value = String(Math.round(v * 1000));
      seek.style.setProperty('--p', (v * 100).toFixed(1) + '%');
    }
  }

  /* 장을 그리기 전에 부른다 — 이 장에 원음이 있을 때만 바를 보이고, 트랙을 바꾼다 */
  function syncAudioBar() {
    const bar = $('#audioBar');
    if (!bar) return;
    const entry = audioEntryFor();
    const wasPlaying = audio.playing || audio.wantPlay;
    audio.entry = entry;
    const ti = audioTrackForChapter(entry, state.chapterIndex);
    const visible = ti >= 0;
    bar.hidden = !visible;
    document.body.classList.toggle('has-audio', visible);
    if (!visible) {
      bar.dataset.track = '-1';
      bar.dataset.tracks = entry ? String(entry.tracks.length) : '0';
      audio.wantPlay = false;
      if (audio.el && audio.playing) audio.el.pause();
      audio.playing = false;
      audio.track = -1; audio.loadedUrl = ''; audio.dur = 0; audio.pendingSeek = null;
      if (state.seg.on) { state.seg.token += 1; state.seg.on = false; state.seg.idx = -1; clearSegWatch(); }
      state.audioHiTs = -1; clearAudioHighlight();
      state.tsSentences = null; state.sidTs = null; state.tsEls = null;
      paintAudioUI();
      return;
    }
    const barEl = bar;
    barEl.dataset.track = String(ti);
    barEl.dataset.tracks = String(entry.tracks.length);
    if (ti !== audio.track) {
      // 장이 바뀌었다 — 재생 중이었으면 새 장도 이어서 재생한다.
      // 가만히 있을 때는 원음을 받지 않고(메타데이터 요청도 하지 않음) 재생을 누를 때 불러온다.
      const el = ensureAudioEl();
      audio.loadedUrl = '';
      if (!el.paused) el.pause();
      audio.playing = false;
      if (wasPlaying) audio.wantPlay = true;
      audio.track = ti;
      audio.dur = entry.tracks[ti].dur || 0;
      audio.pendingSeek = null;
      audio.lastSave = 0;
      applyAudioRate();
      paintAudioTime(0);
    } else {
      audio.dur = entry.tracks[ti].dur || audio.dur;
      applyAudioRate();
    }
    paintAudioUI();
  }

  /* 장을 다 그린 뒤 — 재생 의사가 있으면 읽고 있는 자리에서 시작한다 */
  function afterChapterAudio(opts) {
    if (!audio.entry || audio.track < 0) {
      audio.wantPlay = false;
      return;
    }
    if (audio.wantPlay && !audio.playing) audioStartPlayback((opts && opts.fromAudio) ? 0 : null);
    else if (!audio.wantPlay) paintAudioTime();
  }

  /* 지금 보고 있는 위치 → 이 트랙에서의 읽는 비율 (0~1) */
  function audioReadingFraction() {
    const tr = audio.entry && audio.track >= 0 ? audio.entry.tracks[audio.track] : null;
    if (!tr) return 0;
    const chs = tr.chapters || [state.chapterIndex];
    const pos = Math.max(0, chs.indexOf(state.chapterIndex));
    let frac;
    if (state.settings.mode === 'page') frac = state.pageCount > 1 ? state.pageIndex / state.pageCount : 0;
    else frac = getScrollRatio();
    return clamp((pos + clamp(frac, 0, 1)) / Math.max(1, chs.length), 0, 1);
  }
  function sameAudioReadingPos(saved) {
    if (!saved || saved.chapter !== state.chapterIndex) return false;
    if (state.settings.mode === 'page') return saved.pageIndex === state.pageIndex;
    return Math.abs((saved.scrollRatio || 0) - getScrollRatio()) < 0.04;
  }
  function audioStartTime() {
    const maxT = Math.max(0, (audio.dur || 0) - 0.5);
    const saved = audio.store.books[state.slug];
    if (saved && saved.track === audio.track && saved.time > 0 && sameAudioReadingPos(saved)) {
      return clamp(saved.time, 0, maxT); // 같은 자리에서 멈췄다 — 멈춘 초 그대로
    }
    // 문장 타임스탬프가 있으면 지금 화면 맨 위 문장의 시각부터 정확히 시작한다
    if (state.tsSentences) {
      if (!state.sidTs) buildSidTsMap();
      const anchorSid = state.settings.mode === 'page' ? getAnchorSidPage() : getAnchorSidScroll();
      const tsi = tsIndexForSid(anchorSid);
      if (tsi >= 0 && state.tsSentences[tsi]) return clamp(state.tsSentences[tsi].s - 0.08, 0, maxT);
    }
    return clamp(audioReadingFraction() * (audio.dur || 0), 0, maxT); // 지금 보는 위치부터
  }
  function setAudioTime(t) {
    const el = ensureAudioEl();
    const maxT = Math.max(0, (audio.dur || 0) - 0.25);
    t = clamp(Number(t) || 0, 0, maxT);
    const url = audioTrackUrl(audio.track);
    if (audio.loadedUrl === url && el.readyState >= 1) {
      try { el.currentTime = t; audio.pendingSeek = null; } catch (e) { audio.pendingSeek = t; }
    } else {
      audio.pendingSeek = t;
    }
    paintAudioTime(t);
  }
  function audioStartPlayback(startOverride) {
    if (!audio.entry || audio.track < 0) return;
    const el = ensureAudioEl();
    const url = audioTrackUrl(audio.track);
    const start = startOverride != null ? clamp(startOverride, 0, Math.max(0, (audio.dur || 0) - 0.5)) : audioStartTime();
    if (audio.loadedUrl !== url) {
      audio.loadedUrl = url; audio.pendingSeek = start; el.src = url; el.load();
    } else if (el.paused || Math.abs((el.currentTime || 0) - start) > 1.5) {
      setAudioTime(start);
    }
    audio.wantPlay = true;
    applyAudioRate();
    paintAudioUI();
    const p = el.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return;
        audio.playing = false; audio.wantPlay = false; paintAudioUI();
        toast('원음을 재생하지 못했어요. 연결을 확인해 주세요.');
      });
    }
  }
  function audioPause() {
    audio.wantPlay = false;
    if (audio.el && !audio.el.paused) audio.el.pause();
    audio.playing = false;
    paintAudioUI();
    saveAudioPos(true);
  }
  function toggleAudio() {
    if (!audio.entry || audio.track < 0) return;
    if (audio.playing) audioPause();
    else audioStartPlayback(null);
  }
  function saveAudioPos(force) {
    if (!state.slug || !audio.entry || audio.track < 0) return;
    const el = audio.el;
    const url = audioTrackUrl(audio.track);
    if (!el || audio.loadedUrl !== url) return;
    const now = Date.now();
    if (!force && now - audio.lastSave < 3000) return;
    audio.lastSave = now;
    const t = audio.pendingSeek != null ? audio.pendingSeek : (el.currentTime || 0);
    audio.store.books[state.slug] = {
      track: audio.track,
      time: Math.round(t * 10) / 10,
      chapter: state.chapterIndex,
      pageIndex: state.pageIndex,
      pageCount: state.pageCount,
      scrollRatio: state.settings.mode === 'scroll' ? getScrollRatio() : 0,
      updatedAt: now
    };
    writeLS(LS.audio, audio.store);
  }
  function onAudioEnded() {
    audio.playing = false;
    if (!audio.entry) { paintAudioUI(); return; }
    const next = audio.track + 1;
    if (next >= audio.entry.tracks.length) {
      audio.wantPlay = false;
      paintAudioUI();
      paintAudioTime(audio.dur);
      toast('원음을 끝까지 들었어요');
      return;
    }
    // 다음 트랙(다음 장)으로 자동 연속 재생
    const nextCh = audio.entry.tracks[next].chapters[0];
    audio.wantPlay = true;
    goChapter(nextCh, { dir: 1, fromAudio: true });
  }
  function stopAudioForHome() {
    saveAudioPos(true);
    if (audio.el && !audio.el.paused) audio.el.pause();
    audio.wantPlay = false; audio.playing = false;
    audio.track = -1; audio.loadedUrl = ''; audio.entry = null; audio.dur = 0; audio.pendingSeek = null; audio.lastSave = 0;
    if (state.seg.on) { state.seg.token += 1; state.seg.on = false; state.seg.idx = -1; clearSegWatch(); }
    state.audioHiTs = -1; clearAudioHighlight();
    state.tsSentences = null; state.sidTs = null; state.tsEls = null; state.tsData = null; state.tsSlug = null; state.tsPromise = null;
    const bar = $('#audioBar');
    if (bar) { bar.hidden = true; bar.classList.remove('is-playing'); }
    document.body.classList.remove('has-audio');
  }

  /* ------------------------------------------------------------------ 문장 타임스탬프 싱크 (원음 + 문장 하이라이트 + 여기부터 이어 듣기)
     · books/ts/{slug}.json: { tracks: { "트랙번호": { dur, sentences: [{c,p,s,e,t}] } } } (시각은 트랙 시작 기준)
     · 현재 장에 해당하는 문장만 골라 DOM 문장(.sentence)과 글자로 맞춘다 (다국어 놀이터와 같은 방식)
     · 하이라이트는 은은한 배경만 (테두리·박스 없음) — 페이퍼·세피아·나이트 3테마 공통 */
  const SEG_PAD = 0.12;

  function clearDocSelection() {
    try { const s = window.getSelection ? window.getSelection() : null; if (s && s.removeAllRanges) s.removeAllRanges(); } catch (e) {}
  }

  function loadTsFor(slug) {
    const e = audio.data && audio.data[slug];
    if (!e || !e.ts) return Promise.resolve(null);
    if (state.tsSlug === slug && state.tsData) { applyTsForChapter(); return Promise.resolve(state.tsData); }
    if (state.tsSlug === slug && state.tsPromise) return state.tsPromise;
    state.tsSlug = slug; state.tsData = null; state.tsPromise = null;
    const p = fetch(e.ts, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).then(j => {
      if (state.tsSlug === slug) state.tsData = (j && j.tracks) ? j : null;
      return state.tsData;
    }).catch(() => null).then(d => {
      if (state.slug === slug) {
        applyTsForChapter();
        if (audio.playing && audio.el && !state.seg.on) paintAudioHighlight(audio.el.currentTime || 0);
      }
      return d;
    });
    state.tsPromise = p;
    return p;
  }
  function normTsText(s) {
    return String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function tsKeyOf(item) { if (item._k === undefined) item._k = normTsText(item.t); return item._k; }
  function applyTsForChapter() {
    state.audioHiTs = -1; state.sidTs = null; state.tsEls = null;
    if (!state.tsData || state.tsSlug !== state.slug || audio.track < 0) { state.tsSentences = null; return null; }
    const tr = state.tsData.tracks[String(audio.track)];
    const all = tr && tr.sentences;
    if (!all || !all.length) { state.tsSentences = null; return null; }
    const ci = state.chapterIndex;
    const list = [];
    for (let i = 0; i < all.length; i++) if (all[i].c === ci) list.push(all[i]);
    state.tsSentences = list.length ? list : null;
    if (state.tsSentences) buildSidTsMap();
    return state.tsSentences;
  }
  function buildSidTsMap() {
    state.sidTs = {}; state.tsEls = {};
    const list = state.tsSentences;
    const root = currentFlowRoot();
    if (!list || !list.length || !root) return;
    const els = root.querySelectorAll('.sentence');
    let cursor = 0;
    for (let i = 0; i < els.length; i++) {
      const key = normTsText(els[i].textContent);
      if (!key) continue;
      let hit = -1;
      const lim = Math.min(list.length, cursor + 10);
      for (let j = cursor; j < lim; j++) {
        if (tsKeyOf(list[j]) === key) { hit = j; break; }
      }
      if (hit < 0) {
        const lim2 = Math.min(list.length, cursor + 6);
        for (let j = cursor; j < lim2; j++) {
          const k = tsKeyOf(list[j]);
          if (!k) continue;
          const shorter = Math.min(k.length, key.length);
          if (shorter >= 12 && (k.indexOf(key) >= 0 || key.indexOf(k) >= 0)) { hit = j; break; }
        }
      }
      if (hit >= 0) {
        const sid = els[i].dataset.sid;
        state.sidTs[sid] = hit;
        state.tsEls[hit] = els[i];
        cursor = Math.max(cursor, hit + 1);
      }
    }
  }
  function tsIndexForSid(sid) {
    if (sid == null || !state.tsSentences) return -1;
    if (!state.sidTs) buildSidTsMap();
    const v = state.sidTs ? state.sidTs[sid] : undefined;
    return v == null ? -1 : v;
  }
  function clearAudioHighlight() {
    const root = currentFlowRoot();
    if (root) root.querySelectorAll('.sentence.is-audio').forEach(el => el.classList.remove('is-audio'));
  }
  function findTsEl(idx) {
    if (!state.sidTs) buildSidTsMap();
    const el = state.tsEls ? state.tsEls[idx] : null;
    if (el && document.body.contains(el)) return el;
    return null;
  }
  function revealSentence(el) {
    if (!el) return;
    if (state.settings.mode === 'page') {
      const col = columnOfSid(el.dataset.sid);
      if (col == null) return;
      const pg = clamp(Math.floor(col / state.perView), 0, state.pageCount - 1);
      if (pg !== state.pageIndex) {
        state.pageIndex = pg;
        applyPageTransform();
        updatePageChrome();
        saveProgressDebounced();
      }
    } else {
      const r = el.getBoundingClientRect();
      const bottomLimit = window.innerHeight - (document.body.classList.contains('has-audio') ? 116 : 66);
      if (r.top < 58 || r.bottom > bottomLimit) {
        try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
      }
    }
  }
  function paintAudioHighlight(t) {
    const list = state.tsSentences;
    if (!list || !list.length) return;
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      if (t >= list[i].s - 0.06 && t < list[i].e) { idx = i; break; }
      if (list[i].s - 0.06 > t) break;
    }
    if (idx < 0) {
      const prev = state.audioHiTs;
      if (prev >= 0 && list[prev] && t >= list[prev].s && t < list[prev].e + 0.75) idx = prev;
      else return;
    }
    if (idx === state.audioHiTs) {
      const onNow = findTsEl(idx);
      if (onNow) { if (!onNow.classList.contains('is-audio')) { clearAudioHighlight(); onNow.classList.add('is-audio'); } return; }
    }
    const target = findTsEl(idx);
    if (!target) return;
    clearAudioHighlight();
    state.audioHiTs = idx;
    target.classList.add('is-audio');
    revealSentence(target);
  }

  function applyPendingAudioSeek() {
    const el = audio.el;
    if (!el || audio.pendingSeek == null || el.readyState < 1) return;
    const d = (isFinite(el.duration) && el.duration > 0) ? el.duration : (audio.dur || 0);
    let t = audio.pendingSeek;
    if (d > 0) t = Math.min(t, Math.max(0, d - 0.3));
    try { el.currentTime = t; } catch (e) {}
    audio.pendingSeek = null;
  }

  /* 해석 시트 '▶ 여기부터 이어 듣기' — 그 문장의 시작(0.1초 앞)으로 시크해 평소 원음 재생처럼 이어 간다 */
  function audioPlayFromTs(idx) {
    if (!audio.entry || audio.track < 0) return false;
    const list = state.tsSentences;
    const item = list && list[idx];
    if (!item) return false;
    const el = ensureAudioEl();
    if (state.seg.on) stopAudioSegment(false);
    const url = audioTrackUrl(audio.track);
    const target = Math.max(0, Number(item.s) - 0.1);
    audio.lastSave = 0;
    audio.wantPlay = true;
    if (audio.loadedUrl !== url) {
      audio.loadedUrl = url; audio.pendingSeek = target;
      el.src = url; el.load();
    } else if (el.readyState >= 1) {
      try { el.currentTime = target; audio.pendingSeek = null; } catch (e) { audio.pendingSeek = target; }
    } else {
      audio.pendingSeek = target;
    }
    applyAudioRate();
    state.audioHiTs = -1; clearAudioHighlight();
    paintAudioHighlight(Number(item.s) || 0);
    paintAudioUI();
    const p = el.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return;
        audio.playing = false; audio.wantPlay = false; paintAudioUI();
        toast('원음을 재생하지 못했어요. 연결을 확인해 주세요.');
      });
    }
    saveAudioPos(true);
    return true;
  }

  /* 해석 시트 '문장 듣기' — 그 문장의 원음 구간만 정확히 재생 (0.12초 여유) */
  function clearSegWatch() {
    if (state.seg.iv) { clearInterval(state.seg.iv); state.seg.iv = 0; }
    if (state.seg.raf && window.cancelAnimationFrame) { try { window.cancelAnimationFrame(state.seg.raf); } catch (e) {} state.seg.raf = 0; }
  }
  function paintSheetAudioButtons() {
    const b1 = $('#sheetSpeak');
    if (b1) {
      const mine = state.seg.on && state.sheetTs === state.seg.idx;
      b1.classList.toggle('is-on', mine);
      const lbl = b1.querySelector('span');
      if (lbl) lbl.textContent = mine ? '문장 멈추기' : '문장 듣기';
    }
  }
  function stopAudioSegment(resume) {
    if (!state.seg.on) { clearSegWatch(); return; }
    const el = audio.el;
    const was = state.seg.wasPlaying;
    state.seg.token += 1; state.seg.on = false; state.seg.idx = -1;
    clearSegWatch();
    if (el) { try { el.pause(); } catch (e) {} }
    audio.playing = false; audio.wantPlay = false;
    paintSheetAudioButtons(); paintAudioUI(); paintAudioTime();
    state.audioHiTs = -1; clearAudioHighlight();
    saveAudioPos(true);
    if (resume && was) audioStartPlayback(null);
  }
  function finishSegment(ok) {
    const was = state.seg.wasPlaying;
    state.seg.token += 1; state.seg.on = false; state.seg.idx = -1;
    clearSegWatch();
    const el = audio.el;
    if (el) { try { el.pause(); } catch (e) {} }
    audio.playing = false; audio.wantPlay = false;
    paintSheetAudioButtons(); paintAudioUI(); paintAudioTime();
    state.audioHiTs = -1; clearAudioHighlight();
    saveAudioPos(true);
    if (ok && was) audioStartPlayback(null);
  }
  function playAudioSegment(idx) {
    const list = state.tsSentences;
    const ts = list && list[idx];
    if (!ts || !audio.entry || audio.track < 0) return false;
    const el = ensureAudioEl();
    const seg = state.seg;
    if (seg.on) stopAudioSegment(false);
    const wasPlaying = audio.playing || audio.wantPlay;
    const tok = ++seg.token;
    const url = audioTrackUrl(audio.track);
    seg.on = true; seg.idx = idx; seg.wasPlaying = wasPlaying;
    seg.start = Math.max(0, ts.s - SEG_PAD);
    seg.end = Math.max(seg.start + 0.3, ts.e + SEG_PAD);
    audio.playing = false; audio.wantPlay = false;
    paintSheetAudioButtons(); paintAudioUI();
    try { el.pause(); } catch (e) {}
    applyAudioRate();

    function startWatch() {
      if (tok !== seg.token || !seg.on) return;
      paintSheetAudioButtons();
      const chk = () => {
        if (tok !== seg.token || !seg.on) return;
        const ct = Number(el.currentTime) || 0;
        if (ct >= seg.end - 0.03) { finishSegment(true); return; }
        const target = findTsEl(seg.idx);
        if (target && !target.classList.contains('is-audio')) {
          clearAudioHighlight(); target.classList.add('is-audio'); state.audioHiTs = seg.idx;
        }
      };
      seg.iv = setInterval(chk, 50);
      const loop = () => { if (tok !== seg.token || !seg.on) return; chk(); if (window.requestAnimationFrame) seg.raf = requestAnimationFrame(loop); };
      if (window.requestAnimationFrame) seg.raf = requestAnimationFrame(loop);
    }
    function playNow() {
      if (tok !== seg.token || !seg.on) return;
      applyAudioRate();
      let p;
      try { p = el.play(); } catch (e) { finishSegment(false); return; }
      if (p && p.catch) p.catch(() => { if (tok === seg.token && seg.on) finishSegment(false); });
      startWatch();
    }
    function seekAndPlay() {
      if (tok !== seg.token || !seg.on) return;
      const target = seg.start;
      if (audio.loadedUrl === url && el.readyState >= 1 && Math.abs((el.currentTime || 0) - target) <= 0.05) { playNow(); return; }
      if (audio.loadedUrl !== url) { audio.loadedUrl = url; audio.pendingSeek = target; el.src = url; el.load(); }
      else audio.pendingSeek = target;
      let done = false;
      const deadline = Date.now() + 1800;
      const poll = () => {
        if (done || tok !== seg.token || !seg.on) return;
        if (el.readyState >= 1 && audio.pendingSeek != null) {
          const d = (isFinite(el.duration) && el.duration > 0) ? el.duration : (audio.dur || 0);
          const t = d > 0 ? Math.min(target, Math.max(0, d - 0.3)) : target;
          try { el.currentTime = t; } catch (e) {}
          audio.pendingSeek = null;
        }
        if (el.readyState >= 1 && Math.abs((el.currentTime || 0) - target) <= 0.1) { done = true; playNow(); return; }
        if (Date.now() > deadline) { done = true; playNow(); return; }
        setTimeout(poll, 40);
      };
      poll();
    }
    seekAndPlay();
    paintAudioTime(seg.start);
    return true;
  }
  function toggleSheetSpeak() {
    const idx = state.sheetTs;
    if (idx < 0 || !state.tsSentences || !state.tsSentences[idx]) return;
    if (state.seg.on && state.seg.idx === idx) { stopAudioSegment(false); return; }
    playAudioSegment(idx);
  }
  function playFromSheet() {
    const idx = state.sheetTs;
    if (idx < 0) return;
    closeSentenceSheet();
    audioPlayFromTs(idx);
  }

  /* ------------------------------------------------------------------ open / close book */
  async function openBook(slug) {
    if (!state.catalog) return;
    const meta = state.catalog.books.find(b => b.id === slug);
    if (!meta) return;
    let data;
    try {
      const res = await fetch(meta.file, { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
    } catch (e) {
      toast('책을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.');
      return;
    }
    closeSettings(); closeDrawer(); closeWordPopup(); closeSentenceSheet(true);
    state.book = data;
    state.bookMeta = meta;
    state.slug = slug;
    state.chapterIndex = 0;
    state.pageIndex = 0;
    state.columns = 1;
    state.pageCount = 1;
    state.chapterCols = {};
    state.layoutSig = '';
    state.chapterChars = data.chapters.map(c => c.paragraphs.reduce((s, p) => s + p.length, 0));
    const saved = state.progress[slug];
    let anchorSid = null, scrollRatio = 0;
    if (saved && typeof saved.chapter === 'number' && saved.chapter >= 0 && saved.chapter < data.chapters.length) {
      state.chapterIndex = saved.chapter;
      anchorSid = saved.sid || null;
      scrollRatio = saved.scrollRatio || 0;
    }
    applyTheme();
    applyFontVars();
    $('#shelfView').hidden = true;
    $('#readerView').hidden = false;
    document.body.classList.add('reader-open');
    if (document.fonts && document.fonts.ready && document.fonts.status !== 'loaded') {
      try { await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 700))]); } catch (e) {}
    }
    updateReaderHeader();
    renderChapterContent(anchorSid, { scrollRatio: scrollRatio });
    if (audio.data && audio.data[slug] && audio.data[slug].ts) loadTsFor(slug);
  }
  function goHome() {
    if (state.book && state.slug) saveProgressNow();
    stopAudioForHome();
    closeWordPopup(); closeSentenceSheet(true); closeSettings(); closeDrawer();
    $('#readerView').hidden = true;
    $('#shelfView').hidden = false;
    document.body.classList.remove('reader-open', 'reader-ko');
    state.book = null; state.bookMeta = null; state.slug = null;
    renderShelf();
  }

  /* ------------------------------------------------------------------ pointer gestures (tap / long-press / swipe) */
  function clearGesture() {
    if (!state.gesture) return;
    const g = state.gesture;
    if (g.timer) clearTimeout(g.timer);
    if (g.sentenceEl) g.sentenceEl.classList.remove('pressing');
    state.gesture = null;
  }
  function onPointerDown(e) {
    if ($('#readerView').hidden) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const t = e.target;
    if (t.closest('.edge-tap')) return;
    if (!t.closest('#pageViewport') && !t.closest('#scrollPaper')) return;
    const sentenceEl = t.closest('.sentence');
    const wordEl = t.closest('.w');
    clearGesture();
    const g = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId, startTime: Date.now(), sentenceEl: sentenceEl, wordEl: wordEl, moved: false, longFired: false, mode: state.settings.mode, timer: null };
    state.gesture = g;
    if (sentenceEl) {
      clearDocSelection();
      g.timer = setTimeout(() => {
        if (state.gesture !== g || g.moved) return;
        g.longFired = true;
        g.sentenceEl.classList.remove('pressing');
        // iOS 길게 누르기 전체 선택·콜아웃이 끼어들지 않게 선택을 지운다.
        // Safari 가 시트를 연 직후 늦게 선택 영역을 잡는 경우가 있어 당장 + 다음 프레임 + 50ms + 180ms 에도 다시 비운다
        clearDocSelection();
        try { if (window.requestAnimationFrame) requestAnimationFrame(clearDocSelection); } catch (e) {}
        setTimeout(clearDocSelection, 50);
        setTimeout(clearDocSelection, 180);
        openSentenceSheet(g.sentenceEl);
        setTimeout(clearDocSelection, 50);
        setTimeout(clearDocSelection, 180);
      }, 450);
    }
  }
  function onPointerMove(e) {
    const g = state.gesture;
    if (!g || (e.pointerId != null && g.pointerId != null && e.pointerId !== g.pointerId)) return;
    g.lastX = e.clientX; g.lastY = e.clientY;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (Math.hypot(dx, dy) > 10 && !g.moved) {
      g.moved = true;
      if (g.timer) { clearTimeout(g.timer); g.timer = null; }
      if (g.sentenceEl) g.sentenceEl.classList.remove('pressing');
    }
  }
  function onPointerUp(e) {
    const g = state.gesture;
    if (!g) return;
    if (e.pointerId != null && g.pointerId != null && e.pointerId !== g.pointerId) return;
    if (g.timer) clearTimeout(g.timer);
    if (g.sentenceEl) g.sentenceEl.classList.remove('pressing');
    state.gesture = null;
    if (g.longFired) {
      // 길게 누르기로 시트를 연 직후 손을 뗄 때 브라우저가 보내는 호환 클릭이
      // 방금 열린 배경·버튼에 닿아 바로 닫히지 않게 잠깐 클릭을 걷어 낸다
      clearDocSelection();
      setTimeout(clearDocSelection, 60);
      state.sheetGhostUntil = Date.now() + 400;
      return;
    }
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    // 가로로 45px 넘게, 세로 움직임보다 더 크게 쓸면 책장을 넘긴다 (다국어 놀이터와 같은 규칙)
    if (g.mode === 'page' && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
      flipPage(dx < 0 ? 1 : -1);
      return;
    }
    if (g.moved) return;
    if (g.wordEl) {
      openWordPopup(g.wordEl);
    } else {
      closeWordPopup();
    }
  }
  function onPointerCancel() {
    clearGesture();
  }
  function onContextMenu(e) {
    if ($('#readerView').hidden) return;
    if (!e.target.closest('#pageViewport') && !e.target.closest('#scrollPaper')) return;
    e.preventDefault();
    const sEl = e.target.closest('.sentence');
    if (!sEl) return;
    if (state.activeSentence && state.activeSentence.sid === sEl.dataset.sid && !$('#sentenceSheet').hidden) return;
    clearDocSelection();
    openSentenceSheet(sEl);
  }

  /* 문장 해석 시트 — 아래로 쓸어 내려 닫기 (다국어 놀이터 #cbSentenceSheet와 같은 감각)
     · 핸들·헤더(.sheet-grip · .sheet-head)는 어디서나 아래로 끌면 따라 내려온다
     · 본문은 내부 스크롤이 맨 위(sheet.scrollTop <= 0)일 때만 아래로 당기면 내려온다
     · 80px 이상 내리거나 빠르게 튕기면 닫힘, 모자라면 탄성 있게 제자리로
     · 마우스·펜은 Pointer Events, 터치는 Touch Events(본문 스크롤을 가로채지 않도록) */
  function bindSheetSwipe() {
    const sheetEl = $('#sentenceSheet');
    const sheetBackEl = $('#sheetBackdrop');
    if (!sheetEl) return;
    let sheetDrag = null;
    let sheetDragEndAt = 0;
    const sheetDragBegin = (target, x, y, src) => {
      if (sheetEl.hidden) return null;
      const header = !!(target && target.closest && target.closest('.sheet-grip, .sheet-head'));
      // 메모 입력칸 안에서 끌 때는 글자 선택·입력칸 조작을 막지 않는다
      if (!header && target && target.closest && target.closest('textarea, input, select')) return null;
      if (!header && sheetEl.scrollTop > 0) return null;
      return { src: src, startX: x, startY: y, startT: Date.now(), dy: 0, active: false, locked: false, header: header };
    };
    const sheetDragMove = (d, x, y) => {
      const dx = x - d.startX;
      const dy = y - d.startY;
      if (!d.active) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (d.locked) return;
        if (Math.abs(dx) > Math.abs(dy)) { d.locked = true; return; }
        if (dy < 0 && !d.header) { d.locked = true; return; }   // 위로 밀기 = 본문 스크롤에 맡김
        if (!d.header && sheetEl.scrollTop > 0) { d.locked = true; return; }
        d.active = true;
        sheetEl.style.animation = 'none';
        sheetEl.classList.remove('is-snapping');
        sheetEl.classList.add('is-dragging');
        if (sheetBackEl) { sheetBackEl.classList.remove('is-snapping'); sheetBackEl.classList.add('is-dragging'); }
      }
      if (d.locked) return;
      const pull = dy > 0 ? dy : 0;
      d.dy = pull;
      sheetEl.style.transform = 'translate(-50%, ' + pull.toFixed(1) + 'px)';
      if (sheetBackEl) sheetBackEl.style.opacity = String(Math.max(0.12, 1 - pull / 380));
    };
    const sheetDragFinish = (d, cancelled) => {
      if (!d || !d.active) return;
      sheetDragEndAt = Date.now();
      state.sheetGhostUntil = Date.now() + 380;
      sheetEl.classList.remove('is-dragging');
      if (sheetBackEl) sheetBackEl.classList.remove('is-dragging');
      const dt = Math.max(1, Date.now() - d.startT);
      const flick = d.dy > 20 && (d.dy / dt) > 0.5;
      if (!cancelled && (d.dy >= 80 || flick)) {
        // 충분히 내렸거나 빠르게 튕겼다 → 아래로 미끄러지며 닫힘 (✕·바깥 탭과 같은 정리)
        const tk = state.sheetToken;
        sheetEl.classList.add('is-snapping');
        if (sheetBackEl) sheetBackEl.classList.add('is-snapping');
        sheetEl.style.transform = 'translate(-50%, 110%)';
        if (sheetBackEl) sheetBackEl.style.opacity = '0';
        setTimeout(() => {
          if (!sheetEl.hidden && state.sheetToken === tk) closeSentenceSheet();
        }, 200);
      } else {
        // 모자란 드래그 → 탄성 있게 제자리로 복귀
        sheetEl.classList.add('is-snapping');
        if (sheetBackEl) sheetBackEl.classList.add('is-snapping');
        sheetEl.style.transform = '';
        if (sheetBackEl) sheetBackEl.style.opacity = '';
        setTimeout(() => {
          sheetEl.classList.remove('is-snapping');
          if (sheetBackEl) sheetBackEl.classList.remove('is-snapping');
        }, 260);
      }
    };
    sheetEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;   // 터치는 아래 touch 이벤트가 맡는다
      if (e.button !== undefined && e.button !== 0) return;
      sheetDrag = sheetDragBegin(e.target, e.clientX, e.clientY, 'pointer');
    });
    window.addEventListener('pointermove', (e) => {
      if (!sheetDrag || sheetDrag.src !== 'pointer') return;
      sheetDragMove(sheetDrag, e.clientX, e.clientY);
    });
    window.addEventListener('pointerup', () => {
      if (!sheetDrag || sheetDrag.src !== 'pointer') return;
      const d = sheetDrag; sheetDrag = null;
      sheetDragFinish(d, false);
    });
    window.addEventListener('pointercancel', () => {
      if (!sheetDrag || sheetDrag.src !== 'pointer') return;
      const d = sheetDrag; sheetDrag = null;
      sheetDragFinish(d, true);
    });
    sheetEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      sheetDrag = sheetDragBegin(e.target, t.clientX, t.clientY, 'touch');
    }, { passive: true });
    sheetEl.addEventListener('touchmove', (e) => {
      if (!sheetDrag || sheetDrag.src !== 'touch' || e.touches.length !== 1) return;
      const t = e.touches[0];
      sheetDragMove(sheetDrag, t.clientX, t.clientY);
      if (sheetDrag.active && !sheetDrag.locked && e.cancelable) e.preventDefault();
    }, { passive: false });
    sheetEl.addEventListener('touchend', () => {
      if (!sheetDrag || sheetDrag.src !== 'touch') return;
      const d = sheetDrag; sheetDrag = null;
      sheetDragFinish(d, false);
    });
    sheetEl.addEventListener('touchcancel', () => {
      if (!sheetDrag || sheetDrag.src !== 'touch') return;
      const d = sheetDrag; sheetDrag = null;
      sheetDragFinish(d, true);
    });
    // 드래그를 마친 직후에 생기는 클릭(✕ 버튼 등)은 누른 것으로 치지 않는다
    sheetEl.addEventListener('click', (e) => {
      if (Date.now() - sheetDragEndAt < 320) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }
  // 길게 누르기·쓸어 닫기 직후의 호환 클릭은 페이지·배경에 닿기 전에 걷어 낸다
  function onGhostClick(e) {
    if (Date.now() < state.sheetGhostUntil) { e.preventDefault(); e.stopPropagation(); }
  }

  /* ------------------------------------------------------------------ global bindings */
  function bindEvents() {
    $('#shelfSettingsBtn').addEventListener('click', openSettings);
    $('#settingsBtn').addEventListener('click', openSettings);
    $('#settingsBackdrop').addEventListener('click', closeSettings);
    $('#homeBtn').addEventListener('click', goHome);
    $('#drawerBtn').addEventListener('click', () => openDrawer());
    $('#drawerClose').addEventListener('click', closeDrawer);
    $('#drawerBackdrop').addEventListener('click', closeDrawer);
    $('#ribbonBtn').addEventListener('click', toggleBookmark);
    $('#prevBtn').addEventListener('click', () => flipPage(-1));
    $('#nextBtn').addEventListener('click', () => flipPage(1));
    $('#edgePrev').addEventListener('click', () => flipPage(-1));
    $('#edgeNext').addEventListener('click', () => flipPage(1));
    $('#sheetBackdrop').addEventListener('click', () => closeSentenceSheet());
    bindSheetSwipe();
    document.addEventListener('click', onGhostClick, true);
    $('#scrollPrevChapter').addEventListener('click', () => { if (state.book) goChapter(state.chapterIndex - 1, { to: 'last', dir: -1 }); });
    $('#scrollNextChapter').addEventListener('click', () => { if (state.book) goChapter(state.chapterIndex + 1, { to: 'first', dir: 1 }); });
    const abPlay = $('#abPlay');
    if (abPlay) abPlay.addEventListener('click', toggleAudio);
    const abRate = $('#abRate');
    if (abRate) abRate.addEventListener('click', cycleAudioRate);
    const abSeek = $('#abSeek');
    if (abSeek) {
      abSeek.addEventListener('input', () => {
        audio.dragging = true;
        const v = Number(abSeek.value) || 0;
        abSeek.style.setProperty('--p', (v / 10).toFixed(1) + '%');
        paintAudioTime(v / 1000 * (audio.dur || 0));
      });
      abSeek.addEventListener('change', () => {
        audio.dragging = false;
        const v = Number(abSeek.value) || 0;
        setAudioTime(v / 1000 * (audio.dur || 0));
        saveAudioPos(true);
      });
    }

    $$('.drawer-tab').forEach(tab => tab.addEventListener('click', () => {
      state.drawerTab = tab.dataset.tab;
      renderDrawer();
    }));
    $('#drawerBody').addEventListener('click', (e) => {
      const delBm = e.target.closest('[data-del-bm]');
      if (delBm) {
        e.stopPropagation();
        const id = delBm.dataset.delBm;
        state.bookmarks[state.slug] = bookmarkList().filter(b => b.id !== id);
        writeLS(LS.bookmarks, state.bookmarks);
        updatePageChrome(); renderDrawer(); return;
      }
      const delNote = e.target.closest('[data-del-note]');
      if (delNote) {
        e.stopPropagation();
        const sid = delNote.dataset.delNote;
        if (state.notes[state.slug]) { delete state.notes[state.slug][sid]; writeLS(LS.notes, state.notes); }
        decorateCurrentChapter(); updateDrawerIfOpen(); return;
      }
      const toc = e.target.closest('.toc-item');
      if (toc) {
        closeDrawer();
        goChapter(Number(toc.dataset.ci), { to: 'first', dir: 1 });
        return;
      }
      const bmItem = e.target.closest('.list-item[data-bm-id]');
      if (bmItem) {
        closeDrawer();
        jumpToLocation(Number(bmItem.dataset.ch), bmItem.dataset.sid);
        return;
      }
      const noteItem = e.target.closest('.list-item[data-note-sid]');
      if (noteItem) {
        closeDrawer();
        jumpToLocation(Number(noteItem.dataset.ch), noteItem.dataset.noteSid);
        return;
      }
    });

    const stage = $('#readerStage');
    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointercancel', onPointerCancel);
    stage.addEventListener('contextmenu', onContextMenu);
    // iOS Safari: 본문에서 시작되는 글자 선택 자체를 막는다 (해석 시트·메모 입력칸은 건드리지 않는다)
    const inProtectedField = (t) => !!(t && t.closest && t.closest('#sentenceSheet, textarea, input, select, [contenteditable="true"]'));
    const onSelectStart = (e) => {
      if (inProtectedField(e.target)) return;
      if (e.target && e.target.closest && (e.target.closest('#pageViewport') || e.target.closest('#scrollPaper') || e.target.closest('#readerView'))) e.preventDefault();
    };
    stage.addEventListener('selectstart', onSelectStart, true);
    document.addEventListener('selectstart', onSelectStart, true);
    document.addEventListener('selectionchange', () => {
      if (!state.book) return;
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      if (inProtectedField(el)) return;   // 해석 시트 안 텍스트 선택·복사는 그대로
      clearDocSelection();
    });
    // fallback for browsers that only fire pointercancel on touch
    stage.addEventListener('touchstart', (e) => {
      if (inProtectedField(e.target)) return;
      clearDocSelection();
    }, { passive: true });

    document.addEventListener('pointerdown', (e) => {
      const pop = $('#wordPopup');
      if (pop && !pop.hidden && !e.target.closest('#wordPopup') && !e.target.closest('.w')) closeWordPopup();
    }, true);

    $('#scrollMode').addEventListener('scroll', () => {
      if ($('#scrollMode').hidden || !state.book) return;
      updatePageChrome();
      saveProgressDebounced();
    }, { passive: true });

    window.addEventListener('resize', () => {
      clearTimeout(window.__libResizeTimer);
      window.__libResizeTimer = setTimeout(() => {
        if (state.book && !$('#readerView').hidden) {
          if (state.settings.mode === 'page') {
            const anchor = getAnchorSidPage();
            layoutPageChapter(anchor, {});
          } else { applyMetrics(computeMetrics()); updatePageChrome(); }
        } else {
          renderShelf();
        }
      }, 140);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.settingsOpen) { closeSettings(); return; }
        const d = $('#drawer');
        if (d && !d.hidden) { closeDrawer(); return; }
        const sh = $('#sentenceSheet');
        if (sh && !sh.hidden) { closeSentenceSheet(); return; }
        const pop = $('#wordPopup');
        if (pop && !pop.hidden) { closeWordPopup(); return; }
        return;
      }
      if ($('#readerView').hidden || !state.book) return;
      if (state.settingsOpen) return;
      if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { if (state.settings.mode === 'page') { e.preventDefault(); flipPage(1); } }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { if (state.settings.mode === 'page') { e.preventDefault(); flipPage(-1); } }
    });

    window.addEventListener('pagehide', () => { try { if (state.book) { saveProgressNow(); saveAudioPos(true); } } catch (e) {} });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && state.book) { saveProgressNow(); saveAudioPos(true); } });
  }

  /* ------------------------------------------------------------------ init */
  async function init() {
    applyTheme();
    applyFontVars();
    try {
      const res = await fetch('books/catalog.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.catalog = await res.json();
    } catch (e) {
      $('#shelfRows').innerHTML = '<div class="shelf-empty">서재를 불러오지 못했어요. 새로고침해 주세요.</div>';
      return;
    }
    try {
      const ares = await fetch('books/audio.json', { cache: 'no-cache' });
      if (ares.ok) {
        const ad = await ares.json();
        state.audioData = (ad && ad.books) ? ad.books : null;
        audio.data = state.audioData;
      }
    } catch (e) { /* 원음 목록은 없어도 서재는 그대로 동작한다 */ }
    const sub = $('.brand-sub');
    if (sub) sub.textContent = '시간이 지나도 빛을 잃지 않는 ' + state.catalog.books.length + '권의 원서';
    renderShelf();
    bindEvents();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
