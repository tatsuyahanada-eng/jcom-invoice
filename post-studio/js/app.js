// Post Studio — Muse で作った文章・画像を取り込み、精査し、保存し、投稿の直前まで準備する PWA

import { db, openDb, getSetting, setSetting, emptyPost, savePost, deletePost, addImage, exportAll, importAll, newId } from './db.js';
import { checkPost, PLATFORMS } from './lib/compliance.js';
import { THEME_TYPES, DEFAULT_SCHEDULE, planTheme, buildMusePrompts, dateKey } from './lib/theme.js';
import { reviewPost, explainApiError } from './review.js';
import { shareToApp, copyText, downloadImage, composeUrl } from './share.js';

const STATUS = {
  draft: { label: '下書き', cls: 'st-draft' },
  reviewed: { label: '精査済み', cls: 'st-reviewed' },
  ready: { label: '投稿準備OK', cls: 'st-ready' },
  posted: { label: '投稿済み', cls: 'st-posted' },
};
const VERDICT = {
  ok: { label: '問題なし', cls: 'v-ok', icon: '✅' },
  check: { label: '要確認', cls: 'v-check', icon: '⚠️' },
  ng: { label: '要修正', cls: 'v-ng', icon: '❌' },
};
const SEVERITY = { ng: '❌ 要修正', check: '⚠️ 要確認', tip: '💡 提案' };
const ASPS = ['', 'A8.net', '楽天ROOM', '楽天アフィリエイト', 'Amazon', 'もしもアフィリエイト', 'その他'];
const META_AI_URL = 'https://www.meta.ai/';
const DEFAULT_MODEL = 'claude-opus-5-5';

const app = document.getElementById('app');
let settings;

// ---------- 小さな DOM ヘルパー（ユーザーの文字列は必ず textContent で入れる） ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// replaceChildren は null を "null" という文字として入れてしまうので、空の要素を除いて差し替える
function fill(el, ...children) {
  el.replaceChildren(...children.flat().filter((c) => c != null && c !== false));
}

function toast(message, kind = 'info') {
  const el = h('div', { class: `toast toast-${kind}`, role: 'status' }, message);
  document.body.append(el);
  setTimeout(() => el.classList.add('show'), 10);
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

async function withBusy(button, label, fn) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function fmtDate(ms) {
  return new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
}

function debounce(fn, ms) {
  let t;
  let pending = null;
  const run = () => {
    clearTimeout(t);
    const args = pending;
    pending = null;
    return args ? fn(...args) : undefined;
  };
  const debounced = (...args) => {
    pending = args;
    clearTimeout(t);
    t = setTimeout(run, ms);
  };
  debounced.flush = run;
  return debounced;
}

// 入力途中の自動保存を、画面を離れる・アプリを閉じる前に必ず書き込む
const pendingSaves = new Set();
function flushSaves() {
  return Promise.all([...pendingSaves].map((f) => f()));
}
window.addEventListener('pagehide', flushSaves);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushSaves();
});

const objectUrls = new Set();
function blobUrl(blob) {
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  return url;
}
function releaseUrls() {
  for (const u of objectUrls) URL.revokeObjectURL(u);
  objectUrls.clear();
}

// ---------- 初期化 ----------

async function loadSettings() {
  if (!(await getSetting('seeded', false))) {
    const seed = await (await fetch('data/seed.json')).json();
    await setSetting('profile', seed.profile);
    await setSetting('seasonal', seed.seasonal);
    for (const c of seed.cases) await db.put('cases', c);
    for (const n of seed.notes) await db.put('notes', n);
    await setSetting('seeded', true);
  }
  settings = {
    apiKey: await getSetting('apiKey', ''),
    model: await getSetting('model', DEFAULT_MODEL),
    effort: await getSetting('effort', 'medium'),
    profile: await getSetting('profile', {}),
    seasonal: await getSetting('seasonal', {}),
    schedule: await getSetting('schedule', DEFAULT_SCHEDULE),
  };
}

function checkOptions() {
  return { blockedTerms: settings.profile.blockedTerms ?? [], platforms: settings.profile.platforms ?? ['x', 'threads'] };
}

// 共有シート（Muse → このアプリ）から届いたものを下書きにする
async function receiveShare() {
  const cache = await caches.open('share-inbox');
  const metaRes = await cache.match('__share/meta');
  if (!metaRes) return null;
  const meta = await metaRes.json();
  // 共有元の URL（Meta AI の会話リンクなど）は本文に入れず、参照用に残す
  const post = emptyPost({
    text: meta.text || '',
    source: { from: 'share', url: meta.url || '', title: meta.title || '' },
  });
  for (let i = 0; i < meta.fileCount; i++) {
    const res = await cache.match(`__share/file/${i}`);
    if (!res) continue;
    const blob = await res.blob();
    const image = await addImage(post.id, blob, meta.fileNames?.[i] ?? '');
    post.imageIds.push(image.id);
  }
  await savePost(post);
  for (const key of await cache.keys()) await cache.delete(key);
  return post;
}

// ---------- ルーティング ----------

const routes = [
  [/^#?\/?$/, viewHome],
  [/^#\/posts(?:\/(\w+))?$/, (m) => viewPosts(m[1])],
  [/^#\/post\/([\w-]+)$/, (m) => viewPost(m[1])],
  [/^#\/notes$/, viewNotes],
  [/^#\/cases$/, viewCases],
  [/^#\/settings$/, viewSettings],
];

async function render() {
  await flushSaves();
  pendingSaves.clear();
  releaseUrls();
  const hash = location.hash || '#/';
  for (const [re, view] of routes) {
    const m = hash.match(re);
    if (m) {
      const node = await view(m);
      app.replaceChildren(node);
      window.scrollTo(0, 0);
      highlightNav(hash);
      return;
    }
  }
  location.hash = '#/';
}

function highlightNav(hash) {
  for (const a of document.querySelectorAll('nav.tabs a')) {
    const re = new RegExp(a.dataset.match);
    a.classList.toggle('active', re.test(hash));
  }
}

// ---------- ホーム（今日のお題） ----------

async function currentTheme(forcedType) {
  const [notes, cases, posts] = await Promise.all([db.all('notes'), db.all('cases'), db.all('posts')]);
  notes.sort((a, b) => a.createdAt - b.createdAt);
  return planTheme({ date: new Date(), schedule: settings.schedule, notes, cases, posts, seasonal: settings.seasonal, forcedType });
}

function profileForPrompt() {
  const p = settings.profile;
  const ctas = p.ctas?.length ? p.ctas : ['気軽に DM ください'];
  return { persona: p.persona ?? '', cta: ctas[new Date().getDate() % ctas.length], hashtags: p.hashtags ?? [] };
}

async function createFromTheme(theme) {
  const post = emptyPost({
    source: { from: 'manual' },
    theme: { type: theme.type, label: theme.label, noteId: theme.note?.id ?? null, caseId: theme.caseStudy?.id ?? null, date: theme.date },
  });
  await savePost(post);
  if (theme.note) await db.put('notes', { ...theme.note, usedAt: Date.now() });
  location.hash = `#/post/${post.id}`;
}

async function viewHome() {
  let theme = await currentTheme();
  const posts = await db.all('posts');
  const counts = Object.fromEntries(Object.keys(STATUS).map((s) => [s, posts.filter((p) => p.status === s).length]));
  const notesLeft = (await db.all('notes')).filter((n) => !n.usedAt).length;

  const themeTop = h('div');
  const stepsBox = h('div');
  const affiliateFields = { name: h('input', { placeholder: '商品・サービス名' }), points: h('input', { placeholder: '伝えたい点（実際に使った感想）' }), ng: h('input', { placeholder: '使ってはいけない表現（案件の条件）' }) };

  function drawTheme() {
    const prompts = buildMusePrompts(theme, profileForPrompt(), {
      affiliate: theme.type === 'affiliate' ? { name: affiliateFields.name.value, points: affiliateFields.points.value, ng: affiliateFields.ng.value } : undefined,
    });
    const detail = theme.note
      ? h('p', { class: 'theme-detail' }, '📝 ネタ帳: ', theme.note.text)
      : theme.caseStudy
        ? h('p', { class: 'theme-detail' }, '🛠 事例: ', theme.caseStudy.title)
        : theme.seasonal.length
          ? h('p', { class: 'theme-detail muted' }, '季節の話題: ', theme.seasonal.join('、'))
          : null;
    fill(themeTop,
      h('div', { class: 'theme-head' }, h('span', { class: 'badge' }, theme.date), h('h2', {}, theme.label)),
      h('p', { class: 'muted' }, THEME_TYPES[theme.type].goal),
      detail);
    // 入力欄は描き直さない（入力中にフォーカスが外れないように）
    affiliateBox.hidden = theme.type !== 'affiliate';
    fill(stepsBox,
      h('div', { class: 'steps' },
        h('div', { class: 'step' }, h('span', { class: 'step-no' }, '1'), h('div', {},
          h('strong', {}, 'Muse 用の指示文をコピー'),
          h('div', { class: 'row' },
            h('button', { onclick: async () => { await copyText(buildMusePrompts(theme, profileForPrompt(), { affiliate: theme.type === 'affiliate' ? { name: affiliateFields.name.value, points: affiliateFields.points.value, ng: affiliateFields.ng.value } : undefined }).text); toast('文章用の指示文をコピーしました'); } }, '文章用'),
            h('button', { onclick: async () => { await copyText(prompts.image); toast('画像用の指示文をコピーしました'); } }, '画像用'),
            h('a', { class: 'button', href: META_AI_URL, target: '_blank', rel: 'noopener' }, 'Meta AI を開く ↗'),
          ),
          h('details', {}, h('summary', {}, '指示文を見る'), h('pre', { class: 'prompt' }, prompts.text), h('pre', { class: 'prompt' }, prompts.image)),
        )),
        h('div', { class: 'step' }, h('span', { class: 'step-no' }, '2'), h('div', {},
          h('strong', {}, 'Muse で作った文章・画像を取り込む'),
          h('p', { class: 'muted small' }, 'Meta AI の「共有」からこのアプリを選ぶと自動で下書きになります。または下のボタンで作成して貼り付け。'),
          h('button', { class: 'primary', onclick: () => createFromTheme(theme) }, 'このお題で下書きを作る'),
        )),
      ),
    );
  }

  const typeSelect = h('select', { 'aria-label': 'お題を変える', onchange: async (e) => { theme = await currentTheme(e.target.value || undefined); drawTheme(); } },
    h('option', { value: '' }, '曜日のおすすめ'),
    ...Object.entries(THEME_TYPES).map(([k, t]) => h('option', { value: k }, t.label)));
  const affiliateBox = h('div', { class: 'stack', hidden: true }, ...Object.values(affiliateFields));
  for (const f of Object.values(affiliateFields)) f.addEventListener('input', debounce(drawTheme, 300));
  drawTheme();

  return h('section', {},
    h('div', { class: 'card' }, h('div', { class: 'card-title' }, h('span', {}, '今日のお題'), typeSelect), themeTop, affiliateBox, stepsBox),
    notesLeft < 2 ? h('div', { class: 'notice' }, `ネタ帳の未使用メモが残り ${notesLeft} 件です。`, h('a', { href: '#/notes' }, 'ネタ帳に書き足す')) : null,
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, '投稿の状況')),
      h('div', { class: 'stats' }, ...Object.entries(STATUS).map(([k, s]) =>
        h('a', { class: `stat ${s.cls}`, href: `#/posts/${k}` }, h('b', {}, String(counts[k])), h('span', {}, s.label)))),
      h('div', { class: 'row' },
        h('button', { onclick: async () => { const p = emptyPost({ source: { from: 'manual' } }); await savePost(p); location.hash = `#/post/${p.id}`; } }, '＋ お題なしで作成'),
        h('button', { onclick: pasteNewPost }, '📋 貼り付けて作成'),
      ),
    ),
  );
}

// クリップボードの文章・画像からそのまま下書きを作る
async function pasteNewPost() {
  const post = emptyPost({ source: { from: 'paste' } });
  try {
    if (navigator.clipboard.read) {
      for (const item of await navigator.clipboard.read()) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) post.imageIds.push((await addImage(post.id, await item.getType(imgType))).id);
        else if (item.types.includes('text/plain')) post.text += await (await item.getType('text/plain')).text();
      }
    } else {
      post.text = await navigator.clipboard.readText();
    }
  } catch {
    toast('クリップボードを読めませんでした。下書きに直接貼り付けてください', 'warn');
  }
  await savePost(post);
  location.hash = `#/post/${post.id}`;
}

// ---------- 投稿一覧 ----------

async function viewPosts(filter) {
  const posts = (await db.all('posts')).filter((p) => !filter || p.status === filter).sort((a, b) => b.updatedAt - a.updatedAt);
  const images = new Map((await db.all('images')).map((i) => [i.id, i]));
  return h('section', {},
    h('div', { class: 'filters' },
      h('a', { href: '#/posts', class: !filter ? 'active' : '' }, 'すべて'),
      ...Object.entries(STATUS).map(([k, s]) => h('a', { href: `#/posts/${k}`, class: filter === k ? 'active' : '' }, s.label))),
    posts.length === 0 ? h('p', { class: 'empty' }, 'まだありません') : null,
    ...posts.map((p) => {
      const img = images.get(p.imageIds[0]);
      return h('a', { class: 'post-row card', href: `#/post/${p.id}` },
        img ? h('img', { src: blobUrl(img.blob), alt: '' }) : h('div', { class: 'noimg' }, '画像なし'),
        h('div', { class: 'post-row-body' },
          h('div', { class: 'row tight' },
            h('span', { class: `badge ${STATUS[p.status].cls}` }, STATUS[p.status].label),
            p.theme ? h('span', { class: 'badge' }, p.theme.label) : null,
            p.affiliate?.asp ? h('span', { class: 'badge pr' }, 'PR') : null,
            p.review ? h('span', {}, VERDICT[p.review.verdict].icon) : null),
          h('p', { class: 'snippet' }, (p.text || '（本文なし）').slice(0, 80)),
          h('span', { class: 'muted small' }, `更新 ${fmtDate(p.updatedAt)}`)),
      );
    }),
  );
}

// ---------- 投稿の編集・精査・投稿準備 ----------

async function viewPost(id) {
  let post = await db.get('posts', id);
  if (!post) {
    toast('投稿が見つかりません', 'warn');
    location.hash = '#/posts';
    return h('div');
  }
  const persist = async () => {
    post = await savePost(post);
  };
  const persistSoon = debounce(persist, 300);
  pendingSaves.add(persistSoon.flush);

  const note = post.theme?.noteId ? await db.get('notes', post.theme.noteId) : null;
  const caseStudy = post.theme?.caseId ? await db.get('cases', post.theme.caseId) : null;

  // --- 画像 ---
  const imageGrid = h('div', { class: 'image-grid' });
  async function drawImages() {
    const imgs = (await Promise.all(post.imageIds.map((i) => db.get('images', i)))).filter(Boolean);
    fill(imageGrid, 
      ...imgs.map((img, i) => h('figure', {},
        h('img', { src: blobUrl(img.blob), alt: `画像${i + 1}` }),
        h('figcaption', { class: 'row tight' },
          h('button', { class: 'small', onclick: () => downloadImage(img, i) }, '保存'),
          h('button', { class: 'small danger', onclick: async () => {
            if (!confirm('この画像を削除しますか？')) return;
            post.imageIds = post.imageIds.filter((x) => x !== img.id);
            await db.delete('images', img.id);
            await persist();
            drawImages();
          } }, '削除')))),
      h('label', { class: 'add-image' }, '＋ 画像を追加',
        h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: async (e) => {
          for (const f of e.target.files) post.imageIds.push((await addImage(post.id, f, f.name)).id);
          await persist();
          drawImages();
        } })),
    );
  }

  // --- 本文と機械チェック ---
  const textMain = h('textarea', { rows: 9, placeholder: 'Muse で作った本文を貼り付け（Threads / Bluesky 用）', value: post.text });
  const textX = h('textarea', { rows: 5, placeholder: 'X 用の短い版（空なら本文をそのまま使う）', value: post.textX });
  const checkBox = h('div', { class: 'checks' });
  const staleNote = h('p', { class: 'notice small', hidden: true }, '精査のあとに本文が変わりました。もう一度精査してください。');

  function textSignature() {
    return JSON.stringify([post.text, post.textX, post.imageIds, post.affiliate]);
  }

  function drawChecks() {
    const r = checkPost(post, checkOptions());
    fill(checkBox, 
      h('div', { class: 'counts' }, ...Object.entries(r.counts).map(([k, c]) =>
        h('span', { class: c.over ? 'count over' : 'count' }, `${PLATFORMS[k].label} ${c.n}/${c.max}`))),
      ...r.errors.map((e) => h('p', { class: 'err' }, '❌ ', e)),
      ...r.warnings.map((w) => h('p', { class: 'warn' }, '⚠️ ', w)),
      r.ok && r.warnings.length === 0 ? h('p', { class: 'ok' }, '✅ 機械チェックは問題なし') : null,
    );
    staleNote.hidden = !post.review || post.review.signature === textSignature();
    return r;
  }

  for (const [el, key] of [[textMain, 'text'], [textX, 'textX']]) {
    el.addEventListener('input', () => {
      post[key] = el.value;
      if (post.status === 'reviewed' || post.status === 'ready') post.status = 'draft';
      drawChecks();
      drawStatus();
      persistSoon();
    });
  }

  const pasteInto = (el, key) => h('button', { class: 'small', onclick: async () => {
    try {
      const t = await navigator.clipboard.readText();
      el.value = el.value ? `${el.value}\n${t}` : t;
      el.dispatchEvent(new Event('input'));
    } catch {
      toast('クリップボードを読めませんでした。長押しで貼り付けてください', 'warn');
    }
  } }, '📋 貼り付け');

  // --- アフィリエイト ---
  const aff = post.affiliate ?? { asp: '', program: '', memo: '' };
  const affBox = h('details', { class: 'card', open: aff.asp ? true : null },
    h('summary', {}, 'アフィリエイト（PR 投稿の場合）'),
    h('label', {}, 'ASP', h('select', { onchange: (e) => { aff.asp = e.target.value; post.affiliate = aff; drawChecks(); persistSoon(); } },
      ...ASPS.map((a) => h('option', { value: a, selected: a === aff.asp ? true : null }, a || 'なし（通常の投稿）')))),
    h('label', {}, '案件・商品名', h('input', { value: aff.program, oninput: (e) => { aff.program = e.target.value; post.affiliate = aff; persistSoon(); } })),
    h('label', {}, '案件の条件・禁止表現など', h('textarea', { rows: 3, value: aff.memo, oninput: (e) => { aff.memo = e.target.value; post.affiliate = aff; persistSoon(); } })),
  );

  // --- Claude の精査 ---
  const reviewBox = h('div');
  function drawReview() {
    const r = post.review;
    if (!r) {
      fill(reviewBox, h('p', { class: 'muted small' }, '文章・画像・規約を Claude が確認し、指摘と修正版を返します。'));
      return;
    }
    const v = VERDICT[r.verdict];
    fill(reviewBox, 
      h('div', { class: `verdict ${v.cls}` }, `${v.icon} ${v.label}`, h('span', { class: 'muted small' }, ` ${fmtDate(r.at)}`)),
      h('p', {}, r.summary),
      r.issues.length === 0 ? h('p', { class: 'ok' }, '指摘はありません') : null,
      ...r.issues.map((i) => h('div', { class: `issue sev-${i.severity}` },
        h('div', { class: 'row tight' }, h('b', {}, SEVERITY[i.severity]), h('span', { class: 'badge' }, i.category)),
        i.location ? h('blockquote', {}, i.location) : null,
        h('p', {}, i.problem),
        h('p', { class: 'fix' }, '→ ', i.suggestion))),
      r.revised_text && r.revised_text !== post.text ? revisedBlock('修正版（本文）', r.revised_text, 'text', textMain) : null,
      r.revised_text_x && r.revised_text_x !== (post.textX || post.text) ? revisedBlock('修正版（X 用）', r.revised_text_x, 'textX', textX) : null,
    );
  }
  function revisedBlock(title, text, key, el) {
    return h('div', { class: 'revised' },
      h('div', { class: 'row tight' }, h('b', {}, title),
        h('button', { class: 'small', onclick: () => { el.value = text; el.dispatchEvent(new Event('input')); drawReview(); toast('修正版を反映しました'); } }, 'これを反映')),
      h('pre', {}, text));
  }

  const reviewButton = h('button', { class: 'primary', onclick: async (e) => {
    const machine = drawChecks();
    if (!post.text.trim()) return toast('本文を入れてから精査してください', 'warn');
    await withBusy(e.target, '精査中…（30秒ほど）', async () => {
      try {
        const images = (await Promise.all(post.imageIds.map((i) => db.get('images', i)))).filter(Boolean);
        const result = await reviewPost({
          apiKey: settings.apiKey, profile: settings.profile, model: settings.model, effort: settings.effort,
          post, images, theme: post.theme, note, caseStudy, machine,
        });
        post.review = { ...result, signature: textSignature() };
        if (post.status === 'draft') post.status = 'reviewed';
        await persist();
        drawReview();
        drawChecks();
        drawStatus();
      } catch (err) {
        toast(explainApiError(err), 'error');
      }
    });
  } }, 'Claude で精査する');

  // --- ステータスと投稿準備 ---
  const statusBox = h('div');
  const postingBox = h('div');

  function drawStatus() {
    const s = STATUS[post.status];
    const machine = checkPost(post, checkOptions());
    fill(statusBox, 
      h('div', { class: 'row' },
        h('span', { class: `badge big ${s.cls}` }, s.label),
        post.status !== 'ready' && post.status !== 'posted'
          ? h('button', { class: 'primary', disabled: !machine.ok, onclick: async () => {
            const stale = !post.review || post.review.signature !== textSignature();
            if (stale && !confirm('最新の内容でまだ精査していません。このまま投稿準備OKにしますか？')) return;
            if (post.review?.verdict === 'ng' && !stale && !confirm('精査で「要修正」の指摘があります。本当に投稿準備OKにしますか？')) return;
            post.status = 'ready';
            await persist();
            drawStatus();
          } }, '投稿準備OKにする')
          : h('button', { onclick: async () => { post.status = 'draft'; await persist(); drawStatus(); } }, '下書きに戻す'),
      ),
      !machine.ok ? h('p', { class: 'muted small' }, '機械チェックのエラーを直すと「投稿準備OK」にできます') : null,
    );
    drawPosting();
  }

  async function drawPosting() {
    if (post.status !== 'ready' && post.status !== 'posted') {
      fill(postingBox, );
      return;
    }
    const images = (await Promise.all(post.imageIds.map((i) => db.get('images', i)))).filter(Boolean);
    const platforms = settings.profile.platforms ?? ['x', 'threads'];
    fill(postingBox, 
      h('div', { class: 'card posting' },
        h('div', { class: 'card-title' }, h('span', {}, '投稿する（目で確認してから）')),
        h('p', { class: 'muted small' }, '「共有して投稿」で SNS アプリを選ぶと、画像と本文が入った投稿画面が開きます。本文はクリップボードにも入るので、入っていなければ貼り付けてください。'),
        ...platforms.map((name) => {
          const body = name === 'x' ? (post.textX || post.text) : post.text;
          const done = post.posted?.[name];
          return h('div', { class: 'platform' },
            h('div', { class: 'row tight' }, h('b', {}, PLATFORMS[name].label), done ? h('span', { class: 'badge st-posted' }, `投稿済み ${fmtDate(done.at)}`) : null),
            h('pre', { class: 'preview' }, body),
            h('div', { class: 'row' },
              h('button', { class: 'primary', onclick: async () => {
                try {
                  await shareToApp({ text: body, images });
                } catch (err) {
                  if (err.name !== 'AbortError') toast(err.message, 'warn');
                }
              } }, '共有して投稿'),
              h('button', { onclick: async () => { await copyText(body); toast('本文をコピーしました'); } }, '本文コピー'),
              h('a', { class: 'button', href: composeUrl[name](body), target: '_blank', rel: 'noopener' }, '投稿画面を開く ↗'),
              h('button', { onclick: async () => {
                const url = prompt(`${PLATFORMS[name].label} に投稿した URL（分からなければ空のまま OK）`, done?.url ?? '');
                if (url === null) return;
                post.posted = { ...post.posted, [name]: { url: url.trim(), at: Date.now() } };
                post.status = 'posted';
                await persist();
                drawStatus();
              } }, done ? '記録を直す' : '投稿した'),
            ),
            done?.url ? h('a', { href: done.url, target: '_blank', rel: 'noopener', class: 'small' }, done.url) : null,
          );
        }),
        images.length ? h('div', { class: 'row' }, ...images.map((img, i) => h('button', { class: 'small', onclick: () => downloadImage(img, i) }, `画像${i + 1}を保存`))) : null,
      ),
    );
  }

  drawImages();
  drawChecks();
  drawReview();
  drawStatus();

  return h('section', {},
    h('div', { class: 'row space' },
      h('a', { href: '#/posts' }, '← 一覧'),
      h('span', { class: 'muted small' }, post.source?.from === 'share' ? '共有から取り込み' : '', ` 作成 ${fmtDate(post.createdAt)}`)),
    post.theme ? h('div', { class: 'card theme-mini' },
      h('b', {}, post.theme.label),
      note ? h('p', { class: 'small' }, '📝 ', note.text) : null,
      caseStudy ? h('p', { class: 'small' }, '🛠 ', caseStudy.title) : null) : null,
    post.source?.url ? h('p', { class: 'small muted' }, '共有元: ', h('a', { href: post.source.url, target: '_blank', rel: 'noopener' }, post.source.url)) : null,
    statusBox,
    h('div', { class: 'card' }, h('div', { class: 'card-title' }, h('span', {}, '画像')), imageGrid),
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, '本文'), pasteInto(textMain, 'text')), textMain,
      h('div', { class: 'card-title' }, h('span', {}, 'X 用の短い版（任意）'), pasteInto(textX, 'textX')), textX,
      checkBox),
    affBox,
    h('div', { class: 'card' }, h('div', { class: 'card-title' }, h('span', {}, 'Claude の精査'), reviewButton), staleNote, reviewBox),
    postingBox,
    h('div', { class: 'card' },
      h('label', {}, 'メモ', h('textarea', { rows: 2, value: post.memo, oninput: (e) => { post.memo = e.target.value; persistSoon(); } })),
      h('button', { class: 'danger', onclick: async () => {
        if (!confirm('この投稿と画像を削除しますか？（元に戻せません）')) return;
        await deletePost(post);
        location.hash = '#/posts';
      } }, 'この投稿を削除')),
  );
}

// ---------- ネタ帳 ----------

async function viewNotes() {
  const notes = (await db.all('notes')).sort((a, b) => a.createdAt - b.createdAt);
  const input = h('textarea', { rows: 3, placeholder: '例）定例会議の議事録を AI に要約させたら、まとめる時間がほぼゼロになった' });
  return h('section', {},
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, 'ネタ帳に追加')),
      h('p', { class: 'muted small' }, 'SE の仕事・生活で AI を使って楽になったこと、「これアプリにできそう」と思ったことを1件ずつ。勤務先・顧客が特定できることは書かない。上から順に「SEの日常」のお題に使われます。'),
      input,
      h('button', { class: 'primary', onclick: async () => {
        const text = input.value.trim();
        if (!text) return;
        await db.put('notes', { id: newId(), text, createdAt: Date.now(), usedAt: null });
        render();
      } }, '追加')),
    ...notes.map((n) => h('div', { class: `card note ${n.usedAt ? 'used' : ''}` },
      h('p', {}, n.text),
      h('div', { class: 'row space' },
        h('span', { class: 'muted small' }, n.usedAt ? `使用済み ${fmtDate(n.usedAt)}` : '未使用'),
        h('div', { class: 'row tight' },
          n.usedAt ? h('button', { class: 'small', onclick: async () => { await db.put('notes', { ...n, usedAt: null }); render(); } }, '未使用に戻す') : null,
          h('button', { class: 'small danger', onclick: async () => { if (confirm('削除しますか？')) { await db.delete('notes', n.id); render(); } } }, '削除'))))),
  );
}

// ---------- 開発事例 ----------

const CASE_TEMPLATE = { id: '', publishable: false, title: '', platform: '', client: '', problem: '', solution: '', features: [], tech: [], results: '', notes: '' };

async function viewCases() {
  const cases = await db.all('cases');
  const editor = (c) => {
    const area = h('textarea', { rows: 14, class: 'mono', value: JSON.stringify(c, null, 2) });
    return h('details', { class: 'card' },
      h('summary', {}, c.publishable ? '🟢 ' : '⚪ ', c.title || '（新しい事例）'),
      h('p', { class: 'muted small' }, 'この内容だけを根拠に事例の投稿を作ります。顧客名・ブランド名は書かない。results は実測の数字がある場合のみ。'),
      area,
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: async () => {
          try {
            const v = JSON.parse(area.value);
            if (!v.id) v.id = newId().slice(0, 8);
            if (c.id && c.id !== v.id) await db.delete('cases', c.id);
            await db.put('cases', v);
            toast('保存しました');
            render();
          } catch (err) {
            toast(`書式が正しくありません: ${err.message}`, 'error');
          }
        } }, '保存'),
        c.id ? h('button', { class: 'danger', onclick: async () => { if (confirm('削除しますか？')) { await db.delete('cases', c.id); render(); } } }, '削除') : null));
  };
  return h('section', {},
    h('p', { class: 'muted small' }, '🟢 = 投稿に使う（publishable: true）／ ⚪ = 使わない'),
    ...cases.map(editor),
    editor({ ...CASE_TEMPLATE }),
  );
}

// ---------- 設定 ----------

async function viewSettings() {
  const p = settings.profile;
  const f = {
    apiKey: h('input', { type: 'password', autocomplete: 'off', value: settings.apiKey, placeholder: 'sk-ant-...' }),
    model: h('input', { value: settings.model }),
    effort: h('select', {}, ...['low', 'medium', 'high'].map((e) => h('option', { value: e, selected: e === settings.effort ? true : null }, e))),
    persona: h('textarea', { rows: 5, value: p.persona ?? '' }),
    ctas: h('textarea', { rows: 4, value: (p.ctas ?? []).join('\n') }),
    hashtags: h('input', { value: (p.hashtags ?? []).join(' ') }),
    blocked: h('textarea', { rows: 4, value: (p.blockedTerms ?? []).join('\n') }),
  };
  const platformChecks = Object.entries(PLATFORMS).map(([k, v]) =>
    h('label', { class: 'inline' }, h('input', { type: 'checkbox', value: k, checked: (p.platforms ?? ['x', 'threads']).includes(k) }), v.label));
  const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);

  const storageInfo = h('p', { class: 'muted small' });
  if (navigator.storage?.estimate) {
    navigator.storage.estimate().then(async ({ usage }) => {
      const persisted = (await navigator.storage.persisted?.()) ?? false;
      storageInfo.textContent = `使用量 約${(usage / 1024 / 1024).toFixed(1)}MB／${persisted ? '消えにくい保存（永続化）が有効' : '永続化されていません'}`;
    });
  }

  return h('section', {},
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, 'Claude（精査）')),
      h('label', {}, 'API キー', f.apiKey),
      h('p', { class: 'muted small' }, 'この端末の中だけに保存されます（バックアップにも含めません）。console.anthropic.com で作成し、利用上限（月額）を設定しておくと安心です。'),
      h('label', {}, 'モデル', f.model),
      h('label', {}, '精査の深さ（effort）', f.effort)),
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, 'アカウント')),
      h('label', {}, '人物像（精査と Muse 用指示文に使う）', f.persona),
      h('label', {}, 'DM への誘導文（1行に1つ。日替わりで使う）', f.ctas),
      h('label', {}, 'ハッシュタグ候補（スペース区切り）', f.hashtags),
      h('label', {}, '投稿に出してはいけない言葉（顧客名・勤務先など。1行に1つ）', f.blocked),
      h('div', {}, h('span', { class: 'label' }, '使う SNS'), h('div', { class: 'row' }, ...platformChecks))),
    h('button', { class: 'primary wide', onclick: async () => {
      settings.apiKey = f.apiKey.value.trim();
      settings.model = f.model.value.trim() || DEFAULT_MODEL;
      settings.effort = f.effort.value;
      settings.profile = {
        ...p,
        persona: f.persona.value.trim(),
        ctas: lines(f.ctas.value),
        hashtags: f.hashtags.value.split(/\s+/).filter(Boolean),
        blockedTerms: lines(f.blocked.value),
        platforms: platformChecks.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => i.value),
      };
      for (const k of ['apiKey', 'model', 'effort', 'profile']) await setSetting(k, settings[k]);
      toast('保存しました');
    } }, '設定を保存'),
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, 'データの保存とバックアップ')),
      h('p', { class: 'muted small' }, 'データはこの端末のブラウザの中だけにあります。機種変更やブラウザのデータ削除で消えるので、定期的にバックアップしてください。'),
      storageInfo,
      h('div', { class: 'row' },
        h('button', { onclick: async () => {
          const ok = await navigator.storage?.persist?.();
          toast(ok ? '消えにくい保存を有効にしました' : 'ブラウザに許可されませんでした（ホーム画面に追加すると許可されやすくなります）', ok ? 'info' : 'warn');
          render();
        } }, '消えにくい保存を有効にする'),
        h('button', { onclick: async (e) => withBusy(e.target, '作成中…', async () => {
          const data = await exportAll();
          const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
          const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `post-studio-backup-${dateKey(new Date())}.json` });
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
        }) }, 'バックアップを保存'),
        h('label', { class: 'button' }, 'バックアップから復元',
          h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: async (e) => {
            const file = e.target.files[0];
            if (!file || !confirm('バックアップの内容を取り込みます（同じデータは上書き）。よろしいですか？')) return;
            try {
              await importAll(JSON.parse(await file.text()));
              await loadSettings();
              toast('復元しました');
              render();
            } catch (err) {
              toast(err.message, 'error');
            }
          } })))),
  );
}

// ---------- 起動 ----------

async function start() {
  await openDb();
  await loadSettings();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service Worker の登録に失敗', err));
  }
  if (new URLSearchParams(location.search).has('share')) {
    history.replaceState(null, '', location.pathname);
    const post = await receiveShare();
    if (post) {
      toast(`共有から取り込みました（画像${post.imageIds.length}枚）`);
      location.hash = `#/post/${post.id}`;
    }
  }
  window.addEventListener('hashchange', render);
  render();
}

start().catch((err) => {
  app.replaceChildren(h('p', { class: 'err' }, `起動できませんでした: ${err.message}`));
});
