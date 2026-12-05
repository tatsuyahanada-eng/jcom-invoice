// SNS Post Studio — 毎日のルーチン: ① Muse で作る → ② Claude で精査 → ③ 投稿前下書きに保存 → ④ 手動で投稿

import { db, openDb, getSetting, setSetting, emptyPost, savePost, deletePost, addImage, exportAll, importAll, newId } from './db.js';
import { checkPost } from './lib/compliance.js';
import { PLATFORMS, DEFAULT_PLATFORMS, bodyFor, orderPlatforms, iconSvg } from './lib/platforms.js';
import { THEME_TYPES, DEFAULT_SCHEDULE, planTheme, buildMusePrompts, dateKey, monthJst } from './lib/theme.js';
import { reviewPost, explainApiError } from './review.js';
import { shareToApp, copyText, downloadImage } from './share.js';

const STATUS = {
  draft: { label: '作成中', cls: 'st-draft' },
  reviewed: { label: '精査済み', cls: 'st-reviewed' },
  ready: { label: '投稿前下書き', cls: 'st-ready' },
  posted: { label: '投稿済み', cls: 'st-posted' },
};
const STEPS = [
  { key: 'make', short: '作る', title: 'Muse で作る' },
  { key: 'review', short: '精査', title: 'Claude で精査' },
  { key: 'save', short: '保存', title: '投稿前下書きに保存' },
  { key: 'post', short: '投稿', title: '手動で投稿' },
];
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

// SNS のアイコン（platforms.js に書いた固定の SVG。ユーザー入力は含まない）
function pfIcon(name, size = 18) {
  const t = document.createElement('template');
  t.innerHTML = iconSvg(name, size);
  return h('span', { class: `pf-icon pf-${name}`, title: PLATFORMS[name]?.label }, t.content.firstChild);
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

function fmtToday() {
  return new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());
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

const activePlatforms = () => orderPlatforms(settings.profile.platforms ?? DEFAULT_PLATFORMS);

function checkOptions() {
  return { blockedTerms: settings.profile.blockedTerms ?? [], platforms: activePlatforms() };
}

// ---------- 投稿の状態（4つのステップ） ----------

const todayKey = () => dateKey(new Date());
const isEmptyPost = (p) => !p.text.trim() && !p.textX.trim() && p.imageIds.length === 0;
const signature = (p) => JSON.stringify([p.text, p.textX, p.imageIds, p.affiliate]);
const reviewFresh = (p) => Boolean(p.review && p.review.signature === signature(p));
const machineCheck = (p) => checkPost(p, checkOptions());

/** 各ステップが済んだか と 次にやるステップ */
function postSteps(p) {
  const done = [
    Boolean(p) && !isEmptyPost(p) && Boolean(p.text.trim()),
    Boolean(p) && reviewFresh(p),
    Boolean(p) && (p.status === 'ready' || p.status === 'posted'),
    Boolean(p) && p.status === 'posted',
  ];
  const current = done.indexOf(false);
  return { done, current: current === -1 ? STEPS.length : current };
}

async function todayPost() {
  const posts = (await db.all('posts')).filter((p) => p.routineDate === todayKey());
  return posts.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/** 投稿に中身が入ったら、使ったネタ帳のメモを「使用済み」にする */
async function markNoteUsed(post) {
  const id = post.theme?.noteId;
  if (!id || isEmptyPost(post)) return;
  const note = await db.get('notes', id);
  if (note && !note.usedAt) await db.put('notes', { ...note, usedAt: Date.now() });
}

async function persistPost(post) {
  const saved = await savePost(post);
  await markNoteUsed(saved);
  return saved;
}

/** Claude の精査を実行して投稿に保存する */
async function runReview(post) {
  if (!post.text.trim()) throw new Error('本文を入れてから精査してください');
  const [note, caseStudy, images] = await Promise.all([
    post.theme?.noteId ? db.get('notes', post.theme.noteId) : null,
    post.theme?.caseId ? db.get('cases', post.theme.caseId) : null,
    Promise.all(post.imageIds.map((i) => db.get('images', i))).then((a) => a.filter(Boolean)),
  ]);
  const result = await reviewPost({
    apiKey: settings.apiKey, profile: settings.profile, model: settings.model, effort: settings.effort,
    post, images, theme: post.theme, note, caseStudy, machine: machineCheck(post),
  });
  post.review = { ...result, signature: signature(post) };
  if (post.status === 'draft') post.status = 'reviewed';
  return persistPost(post);
}

/** 投稿前下書きに保存できるか（できない理由） */
function readyBlocker(post) {
  const machine = machineCheck(post);
  if (!post.text.trim()) return '本文が空です';
  if (!machine.ok) return '機械チェックのエラーを直してください';
  return null;
}

async function markReady(post) {
  const blocker = readyBlocker(post);
  if (blocker) {
    toast(blocker, 'warn');
    return false;
  }
  const fresh = reviewFresh(post);
  if (!fresh && !confirm('最新の内容でまだ Claude の精査をしていません。このまま投稿前下書きに保存しますか？')) return false;
  if (fresh && post.review.verdict === 'ng' && !confirm('精査で「要修正」の指摘があります。本当に保存しますか？')) return false;
  post.status = 'ready';
  await persistPost(post);
  toast('投稿前下書きに保存しました');
  return true;
}

// 毎日続けられているか（投稿した日が今日／昨日から何日続いているか）
function streakDays(posts) {
  const days = new Set();
  for (const p of posts) for (const v of Object.values(p.posted ?? {})) if (v?.at) days.add(dateKey(new Date(v.at)));
  const d = new Date();
  if (!days.has(dateKey(d))) d.setTime(d.getTime() - 86400000);
  let n = 0;
  while (days.has(dateKey(d))) {
    n++;
    d.setTime(d.getTime() - 86400000);
  }
  return n;
}

// ---------- 取り込み（共有・貼り付け） ----------

/** 今日の投稿が空ならそこへ、なければ新しい投稿として中身を入れる */
async function targetForImport(from) {
  const today = await todayPost();
  if (today && isEmptyPost(today)) {
    today.source = { ...(today.source ?? {}), from };
    return today;
  }
  return emptyPost({ source: { from }, routineDate: today ? null : todayKey() });
}

// 共有シート（Muse → このアプリ）から届いたものを取り込む
async function receiveShare() {
  const cache = await caches.open('share-inbox');
  const metaRes = await cache.match('__share/meta');
  if (!metaRes) return null;
  const meta = await metaRes.json();
  const post = await targetForImport('share');
  post.text = meta.text || '';
  // 共有元の URL（Meta AI の会話リンクなど）は本文に入れず、参照用に残す
  post.source = { ...post.source, url: meta.url || '', title: meta.title || '' };
  for (let i = 0; i < meta.fileCount; i++) {
    const res = await cache.match(`__share/file/${i}`);
    if (!res) continue;
    const image = await addImage(post.id, await res.blob(), meta.fileNames?.[i] ?? '');
    post.imageIds.push(image.id);
  }
  await persistPost(post);
  for (const key of await cache.keys()) await cache.delete(key);
  return post;
}

// クリップボードの文章・画像から取り込む。読み取りはタップ直後に行う（iPhone は非同期処理のあとだと失敗する）
async function pasteImport(theme) {
  let text = '';
  const blobs = [];
  try {
    if (navigator.clipboard.read) {
      for (const item of await navigator.clipboard.read()) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) blobs.push(await item.getType(imgType));
        else if (item.types.includes('text/plain')) text += await (await item.getType('text/plain')).text();
      }
    } else {
      text = await navigator.clipboard.readText();
    }
  } catch {
    toast('クリップボードを読めませんでした。編集画面に直接貼り付けてください', 'warn');
  }
  if (theme) await ensureTodayPost(theme);
  const post = await targetForImport('paste');
  post.text += text;
  for (const blob of blobs) post.imageIds.push((await addImage(post.id, blob)).id);
  await persistPost(post);
  location.hash = `#/post/${post.id}`;
}

// ---------- ルーティング ----------

const routes = [
  [/^#?\/?$/, viewHome],
  [/^#\/posts(?:\/(\w+))?$/, (m) => viewPosts(m[1])],
  [/^#\/post\/([\w-]+)(?:\/(\w+))?$/, (m) => viewPost(m[1], m[2])],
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
      const target = node.dataset.scrollTo && document.getElementById(node.dataset.scrollTo);
      if (target) target.scrollIntoView();
      else window.scrollTo(0, 0);
      highlightNav(hash);
      return;
    }
  }
  location.hash = '#/';
}

function highlightNav(hash) {
  for (const a of document.querySelectorAll('nav.tabs a')) {
    a.classList.toggle('active', new RegExp(a.dataset.match).test(hash));
  }
}

// ---------- 今日のルーチン（ホーム） ----------

async function currentTheme(forcedType) {
  const [notes, cases, posts] = await Promise.all([db.all('notes'), db.all('cases'), db.all('posts')]);
  notes.sort((a, b) => a.createdAt - b.createdAt);
  return planTheme({ date: new Date(), schedule: settings.schedule, notes, cases, posts, seasonal: settings.seasonal, forcedType });
}

async function themeFromPost(p) {
  const note = p.theme.noteId ? await db.get('notes', p.theme.noteId) : null;
  const caseStudy = p.theme.caseId ? await db.get('cases', p.theme.caseId) : null;
  return {
    date: p.theme.date ?? todayKey(), type: p.theme.type, label: p.theme.label, note, caseStudy,
    seasonal: settings.seasonal[String(monthJst(new Date()))] ?? [],
  };
}

const themeRef = (t) => ({ type: t.type, label: t.label, noteId: t.note?.id ?? null, caseId: t.caseStudy?.id ?? null, date: t.date });

function profileForPrompt() {
  const p = settings.profile;
  const ctas = p.ctas?.length ? p.ctas : ['気軽に DM ください'];
  return { persona: p.persona ?? '', cta: ctas[new Date().getDate() % ctas.length], hashtags: p.hashtags ?? [] };
}

/** 今日の投稿（空の器）を用意して、お題を結びつける */
async function ensureTodayPost(theme) {
  let post = await todayPost();
  if (post && !isEmptyPost(post)) return post;
  if (post) post.theme = themeRef(theme);
  else post = emptyPost({ routineDate: todayKey(), source: { from: 'manual' }, theme: themeRef(theme) });
  return savePost(post);
}

function stepCard(index, state, body) {
  const s = STEPS[index];
  return h('section', { class: `step-card is-${state}`, 'aria-label': s.title },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-no' }, state === 'done' ? '✓' : String(index + 1)),
      h('h2', {}, s.title),
      state === 'done' ? h('span', { class: 'step-tag' }, '完了') : state === 'current' ? h('span', { class: 'step-tag now' }, 'いまここ') : null),
    h('div', { class: 'step-body' }, body));
}

function progressBar(steps) {
  return h('ol', { class: 'progress', 'aria-label': '今日の進み具合' },
    ...STEPS.map((s, i) => h('li', { class: steps.done[i] ? 'done' : i === steps.current ? 'current' : '' },
      h('span', { class: 'dot' }, steps.done[i] ? '✓' : String(i + 1)), h('span', { class: 'lbl' }, s.short))));
}

async function viewHome() {
  const today = await todayPost();
  const allPosts = await db.all('posts');
  const steps = postSteps(today);
  const state = (i) => (steps.done[i] ? 'done' : i === steps.current ? 'current' : 'todo');
  const notesLeft = (await db.all('notes')).filter((n) => !n.usedAt).length;
  const streak = streakDays(allPosts);

  // ① Muse で作る
  let theme = today?.theme ? await themeFromPost(today) : await currentTheme();
  const themeBox = h('div');
  const affiliateFields = {
    name: h('input', { placeholder: '商品・サービス名' }),
    points: h('input', { placeholder: '伝えたい点（実際に使った感想）' }),
    ng: h('input', { placeholder: '使ってはいけない表現（案件の条件）' }),
  };
  const affiliateBox = h('div', { class: 'stack', hidden: true }, ...Object.values(affiliateFields));
  const prompts = () => buildMusePrompts(theme, profileForPrompt(), {
    affiliate: theme.type === 'affiliate' ? { name: affiliateFields.name.value, points: affiliateFields.points.value, ng: affiliateFields.ng.value } : undefined,
  });
  const promptView = h('div');

  function drawTheme() {
    const detail = theme.note
      ? h('p', { class: 'theme-detail' }, '📝 ネタ帳: ', theme.note.text)
      : theme.caseStudy
        ? h('p', { class: 'theme-detail' }, '🛠 事例: ', theme.caseStudy.title)
        : theme.seasonal.length
          ? h('p', { class: 'theme-detail muted' }, '季節の話題: ', theme.seasonal.join('、'))
          : null;
    fill(themeBox,
      h('p', { class: 'theme-label' }, theme.label),
      h('p', { class: 'muted small' }, THEME_TYPES[theme.type].goal),
      detail);
    // 入力欄は描き直さない（入力中にフォーカスが外れないように）
    affiliateBox.hidden = theme.type !== 'affiliate';
    const p = prompts();
    fill(promptView, h('pre', { class: 'prompt' }, p.text), h('pre', { class: 'prompt' }, p.image));
  }
  for (const f of Object.values(affiliateFields)) f.addEventListener('input', debounce(drawTheme, 300));

  const typeSelect = h('select', { onchange: async (e) => { theme = await currentTheme(e.target.value || undefined); drawTheme(); } },
    h('option', { value: '' }, '曜日のおすすめ'),
    ...Object.entries(THEME_TYPES).map(([k, t]) => h('option', { value: k, selected: today?.theme?.type === k && !steps.done[0] ? true : null }, t.label)));
  drawTheme();

  const copyPrompt = (kind) => async () => {
    // クリップボードへの書き込みはタップ直後に行う（iPhone は非同期処理のあとだと失敗する）
    await copyText(prompts()[kind]);
    await ensureTodayPost(theme);
    toast(kind === 'text' ? '文章の指示をコピーしました。Meta AI に貼り付けてください' : '画像の指示をコピーしました');
  };

  const makeBody = steps.done[0]
    ? [
      postSummary(today, allPosts),
      h('details', { class: 'sub' }, h('summary', {}, 'お題と Muse への指示をもう一度見る'), themeBox, promptView),
    ]
    : [
      h('div', { class: 'theme' }, themeBox, h('label', {}, 'お題を変える', typeSelect), affiliateBox),
      h('div', { class: 'action-grid' },
        h('button', { class: 'primary', onclick: copyPrompt('text') }, '📋 文章用をコピー'),
        h('button', { onclick: copyPrompt('image') }, '🖼 画像用をコピー'),
        h('a', { class: 'button wide', href: META_AI_URL, target: '_blank', rel: 'noopener', onclick: () => ensureTodayPost(theme) }, 'Meta AI（Muse）を開く ↗')),
      h('details', { class: 'sub' }, h('summary', {}, '指示の中身を見る'), promptView),
      h('div', { class: 'import' },
        h('p', { class: 'import-title' }, 'できたら、ここに取り込む'),
        h('p', { class: 'muted small' }, 'Meta AI の「共有」→「SNS Post Studio」で文章と画像がそのまま入ります（Android）。iPhone はコピーしてから下のボタン。'),
        h('div', { class: 'action-grid' },
          h('button', { class: 'primary wide', onclick: () => pasteImport(theme) }, '📋 貼り付けて取り込む'),
          h('button', { class: 'wide', onclick: async () => { const p = await ensureTodayPost(theme); location.hash = `#/post/${p.id}`; } }, '手で入力する'))),
    ];

  // ② Claude で精査
  let reviewBody;
  if (!steps.done[0]) reviewBody = h('p', { class: 'muted small' }, '① で取り込むと、文章・画像・規約を Claude が確認します。');
  else if (steps.done[1]) reviewBody = reviewSummary(today);
  else {
    reviewBody = [
      h('p', { class: 'muted small' }, '誤字・事実・守秘・景品表示法・ステマ規制・画像などを確認し、修正版を返します（30秒ほど）。'),
      h('button', { class: 'primary wide', onclick: (e) => withBusy(e.target, '精査中…（30秒ほど）', async () => {
        try {
          await runReview(today);
          render();
        } catch (err) {
          toast(explainApiError(err), 'error');
        }
      }) }, 'Claude で精査する'),
    ];
  }

  // ③ 投稿前下書きに保存
  let saveBody;
  if (steps.done[2]) saveBody = h('p', { class: 'ok' }, '保存済みです。投稿するまで「投稿前下書き」に残ります。');
  else if (!steps.done[1]) saveBody = h('p', { class: 'muted small' }, '精査の結果を見て、問題なければ保存します。');
  else {
    const blocker = readyBlocker(today);
    const verdict = today.review.verdict;
    saveBody = [
      verdict !== 'ok' ? h('p', { class: verdict === 'ng' ? 'err' : 'warn' }, verdict === 'ng' ? '要修正の指摘があります。直してから保存してください。' : '要確認の指摘があります。内容を確かめてから保存してください。') : null,
      blocker ? h('p', { class: 'err small' }, blocker) : null,
      h('div', { class: 'action-grid' },
        verdict !== 'ok' || blocker ? h('a', { class: 'button primary', href: `#/post/${today.id}/review` }, '指摘を見て直す') : null,
        h('button', { class: verdict === 'ok' && !blocker ? 'primary wide' : '', disabled: Boolean(blocker), onclick: async () => { if (await markReady(today)) render(); } }, '投稿前下書きに保存')),
    ];
  }

  // ④ 手動で投稿
  let postBody;
  if (!steps.done[2]) postBody = h('p', { class: 'muted small' }, '保存した投稿を、SNS ごとにプレビューで目で確認してから投稿します。');
  else {
    postBody = [
      h('div', { class: 'pf-list' }, ...activePlatforms().map((name) => {
        const done = today.posted?.[name];
        return h('a', { class: `pf-row ${done ? 'is-posted' : ''}`, href: `#/post/${today.id}/post` },
          pfIcon(name, 20), h('span', {}, PLATFORMS[name].label),
          h('span', { class: 'pf-state' }, done ? `投稿済み ${fmtDate(done.at)}` : 'プレビューして投稿 →'));
      })),
    ];
  }

  const counts = Object.fromEntries(Object.keys(STATUS).map((s) => [s, allPosts.filter((p) => p.status === s).length]));
  const waiting = allPosts.filter((p) => p.status === 'ready' && p.id !== today?.id);

  return h('section', {},
    h('div', { class: 'today-head' },
      h('div', {}, h('p', { class: 'today-date' }, fmtToday()), h('h1', {}, '今日のルーチン')),
      h('div', { class: 'streak', title: '投稿が続いている日数' }, h('b', {}, String(streak)), h('span', {}, '日連続'))),
    progressBar(steps),
    steps.current === STEPS.length ? h('div', { class: 'done-banner' }, '🎉 今日の投稿は完了です。おつかれさまでした！') : null,
    stepCard(0, state(0), makeBody),
    stepCard(1, state(1), reviewBody),
    stepCard(2, state(2), saveBody),
    stepCard(3, state(3), postBody),
    waiting.length ? h('div', { class: 'notice' }, `投稿前下書きが ${waiting.length} 件あります。`, h('a', { href: '#/posts/ready' }, '一覧を見る')) : null,
    notesLeft < 2 ? h('div', { class: 'notice' }, `ネタ帳の未使用メモが残り ${notesLeft} 件です。`, h('a', { href: '#/notes' }, 'ネタ帳に書き足す')) : null,
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, 'すべての投稿')),
      h('div', { class: 'stats' }, ...Object.entries(STATUS).map(([k, s]) =>
        h('a', { class: `stat ${s.cls}`, href: `#/posts/${k}` }, h('b', {}, String(counts[k])), h('span', {}, s.label)))),
      h('button', { class: 'wide', onclick: async () => { const p = emptyPost({ source: { from: 'manual' } }); await savePost(p); location.hash = `#/post/${p.id}`; } }, '＋ ルーチンとは別に投稿を作る')),
  );
}

function postSummary(post) {
  const thumb = h('div', { class: 'thumb' });
  if (post.imageIds[0]) db.get('images', post.imageIds[0]).then((img) => img && thumb.append(h('img', { src: blobUrl(img.blob), alt: '' })));
  else thumb.append(h('span', {}, '画像なし'));
  return h('a', { class: 'summary-row', href: `#/post/${post.id}` },
    thumb,
    h('div', { class: 'summary-body' },
      h('p', { class: 'snippet' }, post.text.slice(0, 90)),
      h('span', { class: 'muted small' }, `画像${post.imageIds.length}枚・編集する →`)));
}

function reviewSummary(post) {
  const r = post.review;
  const v = VERDICT[r.verdict];
  const n = { ng: 0, check: 0, tip: 0 };
  for (const i of r.issues) n[i.severity]++;
  return [
    h('div', { class: `verdict ${v.cls}` }, `${v.icon} ${v.label}`),
    h('p', { class: 'small' }, r.summary),
    h('p', { class: 'muted small' }, `要修正 ${n.ng}・要確認 ${n.check}・提案 ${n.tip}　`, h('a', { href: `#/post/${post.id}/review` }, '詳しく見る')),
  ];
}

// ---------- 投稿一覧 ----------

async function viewPosts(filter) {
  const posts = (await db.all('posts')).filter((p) => !filter || p.status === filter).sort((a, b) => b.updatedAt - a.updatedAt);
  const images = new Map((await db.all('images')).map((i) => [i.id, i]));
  return h('section', {},
    h('h1', { class: 'page-title' }, '投稿一覧'),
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
            p.review ? h('span', {}, VERDICT[p.review.verdict].icon) : null,
            ...Object.keys(p.posted ?? {}).filter((k) => PLATFORMS[k]).map((k) => pfIcon(k, 14))),
          h('p', { class: 'snippet' }, (p.text || '（本文なし）').slice(0, 80)),
          h('span', { class: 'muted small' }, p.routineDate ? `${p.routineDate} のルーチン・` : '', `更新 ${fmtDate(p.updatedAt)}`)),
      );
    }),
  );
}

// ---------- 投稿の編集（同じ4ステップで並べる） ----------

async function viewPost(id, section) {
  let post = await db.get('posts', id);
  if (!post) {
    toast('投稿が見つかりません', 'warn');
    location.hash = '#/posts';
    return h('div');
  }
  const persist = async () => {
    post = await persistPost(post);
  };
  const persistSoon = debounce(persist, 300);
  pendingSaves.add(persistSoon.flush);

  const note = post.theme?.noteId ? await db.get('notes', post.theme.noteId) : null;
  const caseStudy = post.theme?.caseId ? await db.get('cases', post.theme.caseId) : null;

  // --- 上部の進み具合（タップでその場所へ） ---
  const stepper = h('nav', { class: 'stepper', 'aria-label': 'ステップ' });
  function drawStepper() {
    const s = postSteps(post);
    fill(stepper, ...STEPS.map((st, i) => h('a', {
      href: `#/post/${post.id}/${st.key}`,
      class: s.done[i] ? 'done' : i === s.current ? 'current' : '',
      onclick: (e) => { e.preventDefault(); document.getElementById(`s-${st.key}`)?.scrollIntoView({ behavior: 'smooth' }); },
    }, h('span', { class: 'dot' }, s.done[i] ? '✓' : String(i + 1)), st.short)));
  }

  // --- ① 画像と本文 ---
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
            changed();
            await persist();
            drawImages();
          } }, '削除')))),
      h('label', { class: 'add-image' }, '＋ 画像を追加',
        h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: async (e) => {
          for (const f of e.target.files) post.imageIds.push((await addImage(post.id, f, f.name)).id);
          changed();
          await persist();
          drawImages();
        } })),
    );
  }

  const textMain = h('textarea', { rows: 9, placeholder: 'Muse で作った本文を貼り付け', value: post.text });
  const textX = h('textarea', { rows: 4, placeholder: 'X 用の短い版（空なら本文をそのまま使う）', value: post.textX });
  for (const [el, key] of [[textMain, 'text'], [textX, 'textX']]) {
    el.addEventListener('input', () => {
      post[key] = el.value;
      changed();
      persistSoon();
    });
  }
  const pasteInto = (el) => h('button', { class: 'small', onclick: async () => {
    try {
      const t = await navigator.clipboard.readText();
      el.value = el.value ? `${el.value}\n${t}` : t;
      el.dispatchEvent(new Event('input'));
    } catch {
      toast('クリップボードを読めませんでした。長押しで貼り付けてください', 'warn');
    }
  } }, '📋 貼り付け');

  // 中身が変わったら、精査済み・保存済みは「作成中」に戻す
  function changed() {
    if (post.status === 'reviewed' || post.status === 'ready') post.status = 'draft';
    drawChecks();
    drawStepper();
    drawSave();
  }

  // --- ② 機械チェックと Claude の精査 ---
  const checkBox = h('div', { class: 'checks' });
  const staleNote = h('p', { class: 'notice small', hidden: true }, '精査のあとに内容が変わりました。もう一度精査してください。');
  function drawChecks() {
    const r = machineCheck(post);
    fill(checkBox,
      h('div', { class: 'counts' }, ...Object.entries(r.counts).map(([k, c]) =>
        h('span', { class: c.over ? 'count over' : 'count' }, pfIcon(k, 13), `${c.n}/${c.max}`))),
      ...r.errors.map((e) => h('p', { class: 'err' }, '❌ ', e)),
      ...r.warnings.map((w) => h('p', { class: 'warn' }, '⚠️ ', w)),
      r.ok && r.warnings.length === 0 ? h('p', { class: 'ok' }, '✅ 機械チェックは問題なし') : null,
    );
    staleNote.hidden = !post.review || reviewFresh(post);
    return r;
  }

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
      r.revised_text && r.revised_text !== post.text ? revisedBlock('修正版（本文）', r.revised_text, textMain) : null,
      r.revised_text_x && r.revised_text_x !== (post.textX || post.text) ? revisedBlock('修正版（X 用）', r.revised_text_x, textX) : null,
    );
  }
  function revisedBlock(title, text, el) {
    return h('div', { class: 'revised' },
      h('div', { class: 'row tight space' }, h('b', {}, title),
        h('button', { class: 'small', onclick: () => { el.value = text; el.dispatchEvent(new Event('input')); drawReview(); toast('修正版を反映しました。もう一度精査すると確実です'); } }, 'これを反映')),
      h('pre', {}, text));
  }
  const reviewButton = h('button', { class: 'primary wide', onclick: (e) => withBusy(e.target, '精査中…（30秒ほど）', async () => {
    try {
      await persistSoon.flush();
      post = await runReview(post);
      drawReview();
      drawChecks();
      drawStepper();
      drawSave();
      document.getElementById('s-review')?.scrollIntoView({ behavior: 'smooth' });
    } catch (err) {
      toast(explainApiError(err), 'error');
    }
  }) }, 'Claude で精査する');

  // --- ③ 投稿前下書きに保存 ---
  const saveBox = h('div');
  function drawSave() {
    const s = STATUS[post.status];
    if (post.status === 'ready' || post.status === 'posted') {
      fill(saveBox,
        h('div', { class: 'row' }, h('span', { class: `badge big ${s.cls}` }, s.label),
          post.status === 'ready' ? h('button', { class: 'small', onclick: async () => { post.status = 'draft'; await persist(); drawSave(); drawStepper(); } }, '作成中に戻す') : null));
    } else {
      const blocker = readyBlocker(post);
      fill(saveBox,
        h('div', { class: 'row' }, h('span', { class: `badge big ${s.cls}` }, s.label)),
        blocker ? h('p', { class: 'err small' }, blocker) : null,
        !reviewFresh(post) ? h('p', { class: 'muted small' }, '先に ② の精査をおすすめします。') : null,
        h('button', { class: 'primary wide', disabled: Boolean(blocker), onclick: async () => {
          await persistSoon.flush();
          if (await markReady(post)) {
            post = await db.get('posts', post.id);
            drawSave();
            drawStepper();
            document.getElementById('s-post')?.scrollIntoView({ behavior: 'smooth' });
          }
        } }, '投稿前下書きに保存'));
    }
    drawPosting();
  }

  // --- ④ 手動で投稿 ---
  const postingBox = h('div');
  async function drawPosting() {
    if (post.status !== 'ready' && post.status !== 'posted') {
      fill(postingBox, h('p', { class: 'muted small' }, '③ で保存すると、ここから SNS ごとに投稿できます。'));
      return;
    }
    const images = (await Promise.all(post.imageIds.map((i) => db.get('images', i)))).filter(Boolean);
    fill(postingBox,
      h('p', { class: 'muted small' }, 'プレビューを目で確認してから「共有して投稿」→ SNS アプリを選ぶと、画像と本文が入った投稿画面が開きます。本文はクリップボードにも入ります。'),
      ...activePlatforms().map((name) => {
        const pf = PLATFORMS[name];
        const body = bodyFor(post, name);
        const done = post.posted?.[name];
        return h('div', { class: 'pf-card' },
          h('div', { class: 'pf-card-head' }, pfIcon(name, 22), h('b', {}, pf.label),
            done ? h('span', { class: 'badge st-posted' }, `投稿済み ${fmtDate(done.at)}`) : null),
          h('div', { class: 'preview' },
            images[0] ? h('div', { class: 'preview-images' }, ...images.map((img) => h('img', { src: blobUrl(img.blob), alt: '' }))) : null,
            h('pre', {}, body)),
          h('div', { class: 'action-grid' },
            h('button', { class: 'primary', onclick: async () => {
              try {
                await shareToApp({ text: body, images });
              } catch (err) {
                if (err.name !== 'AbortError') toast(err.message, 'warn');
              }
            } }, '共有して投稿'),
            h('button', { onclick: async () => { await copyText(body); toast('本文をコピーしました'); } }, '本文コピー'),
            h('a', { class: 'button', href: pf.compose(body), target: '_blank', rel: 'noopener' }, `${pf.label} を開く ↗`),
            h('button', { onclick: async () => {
              const url = prompt(`${pf.label} に投稿した URL（分からなければ空のまま OK）`, done?.url ?? '');
              if (url === null) return;
              post.posted = { ...post.posted, [name]: { url: url.trim(), at: Date.now() } };
              post.status = 'posted';
              await persist();
              drawSave();
              drawStepper();
              toast(`${pf.label} の投稿を記録しました`);
            } }, done ? '記録を直す' : '投稿した ✓')),
          done?.url ? h('a', { href: done.url, target: '_blank', rel: 'noopener', class: 'small' }, done.url) : null,
        );
      }),
      images.length ? h('div', { class: 'row' }, ...images.map((img, i) => h('button', { class: 'small', onclick: () => downloadImage(img, i) }, `画像${i + 1}を保存`))) : null,
    );
  }

  // --- その他（アフィリエイト・メモ・削除） ---
  const aff = post.affiliate ?? { asp: '', program: '', memo: '' };
  const setAff = (k) => (e) => { aff[k] = e.target.value; post.affiliate = aff; changed(); persistSoon(); };
  const affBox = h('details', { class: 'card', open: aff.asp ? true : null },
    h('summary', {}, 'アフィリエイト（PR 投稿の場合）'),
    h('label', {}, 'ASP', h('select', { onchange: setAff('asp') },
      ...ASPS.map((a) => h('option', { value: a, selected: a === aff.asp ? true : null }, a || 'なし（通常の投稿）')))),
    h('label', {}, '案件・商品名', h('input', { value: aff.program, oninput: setAff('program') })),
    h('label', {}, '案件の条件・禁止表現など', h('textarea', { rows: 3, value: aff.memo, oninput: setAff('memo') })),
  );

  drawStepper();
  drawImages();
  drawChecks();
  drawReview();
  drawSave();

  const sec = (key, ...children) => {
    const i = STEPS.findIndex((s) => s.key === key);
    return h('section', { class: 'card step-sec', id: `s-${key}` },
      h('div', { class: 'step-head' }, h('span', { class: 'step-no' }, String(i + 1)), h('h2', {}, STEPS[i].title)), ...children);
  };

  const root = h('section', {},
    h('div', { class: 'row space' },
      h('a', { href: post.routineDate === todayKey() ? '#/' : '#/posts' }, post.routineDate === todayKey() ? '← 今日のルーチン' : '← 一覧'),
      h('span', { class: 'muted small' }, post.source?.from === 'share' ? '共有から取り込み・' : '', `作成 ${fmtDate(post.createdAt)}`)),
    stepper,
    sec('make',
      post.theme ? h('div', { class: 'theme-mini' },
        h('b', {}, post.theme.label),
        note ? h('p', { class: 'small' }, '📝 ', note.text) : null,
        caseStudy ? h('p', { class: 'small' }, '🛠 ', caseStudy.title) : null) : null,
      post.source?.url ? h('p', { class: 'small muted' }, '共有元: ', h('a', { href: post.source.url, target: '_blank', rel: 'noopener' }, post.source.url)) : null,
      h('div', { class: 'field-title' }, h('span', {}, '画像')), imageGrid,
      h('div', { class: 'field-title' }, h('span', {}, '本文'), pasteInto(textMain)), textMain,
      h('div', { class: 'field-title' }, h('span', {}, 'X 用の短い版（任意）'), pasteInto(textX)), textX),
    sec('review', checkBox, staleNote, reviewButton, reviewBox),
    sec('save', saveBox),
    sec('post', postingBox),
    affBox,
    h('details', { class: 'card' },
      h('summary', {}, 'メモ・削除'),
      h('label', {}, 'メモ', h('textarea', { rows: 2, value: post.memo, oninput: (e) => { post.memo = e.target.value; persistSoon(); } })),
      h('button', { class: 'danger', onclick: async () => {
        if (!confirm('この投稿と画像を削除しますか？（元に戻せません）')) return;
        await deletePost(post);
        location.hash = '#/posts';
      } }, 'この投稿を削除')),
  );
  if (section && STEPS.some((s) => s.key === section)) root.dataset.scrollTo = `s-${section}`;
  return root;
}

// ---------- ネタ帳 ----------

async function viewNotes() {
  const notes = (await db.all('notes')).sort((a, b) => a.createdAt - b.createdAt);
  const input = h('textarea', { rows: 3, placeholder: '例）定例会議の議事録を AI に要約させたら、まとめる時間がほぼゼロになった' });
  return h('section', {},
    h('h1', { class: 'page-title' }, 'ネタ帳'),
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
    h('h1', { class: 'page-title' }, '開発事例'),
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
  const current = activePlatforms();
  const platformChecks = Object.entries(PLATFORMS).map(([k, v]) =>
    h('label', { class: 'pf-check' }, h('input', { type: 'checkbox', value: k, checked: current.includes(k) }), pfIcon(k, 18), v.label));
  const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);

  const storageInfo = h('p', { class: 'muted small' });
  if (navigator.storage?.estimate) {
    navigator.storage.estimate().then(async ({ usage }) => {
      const persisted = (await navigator.storage.persisted?.()) ?? false;
      storageInfo.textContent = `使用量 約${(usage / 1024 / 1024).toFixed(1)}MB／${persisted ? '消えにくい保存（永続化）が有効' : '永続化されていません'}`;
    });
  }

  return h('section', {},
    h('h1', { class: 'page-title' }, '設定'),
    h('div', { class: 'card' },
      h('div', { class: 'card-title' }, h('span', {}, '投稿先の SNS')),
      h('div', { class: 'pf-checks' }, ...platformChecks),
      h('p', { class: 'muted small' }, 'チェックした SNS の文字数チェックと投稿ボタンが表示されます。')),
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
      h('label', {}, '投稿に出してはいけない言葉（顧客名・勤務先など。1行に1つ）', f.blocked)),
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
      h('div', { class: 'action-grid' },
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
      toast(`共有から取り込みました（画像${post.imageIds.length}枚）。次は ② 精査です`);
      location.hash = `#/post/${post.id}`;
    }
  }
  window.addEventListener('hashchange', render);
  render();
}

start().catch((err) => {
  app.replaceChildren(h('p', { class: 'err' }, `起動できませんでした: ${err.message}`));
});
