// 投稿前の機械的チェック（確実に判定できるものだけ）。ブラウザと Node の両方で動く。
// error = 直すまで「投稿準備OK」にできない / warning = 目で確認する

import { xWeightedLength, graphemeLength } from './textlen.js';

export const PLATFORMS = {
  x: { label: 'X', max: 280, count: xWeightedLength, unit: 'カウント' },
  threads: { label: 'Threads', max: 500, count: graphemeLength, unit: '文字' },
  bluesky: { label: 'Bluesky', max: 300, count: graphemeLength, unit: '文字' },
};

// 誇大・保証表現（景品表示法・金融商品取引法の観点）
export const RISKY_PHRASES = [
  '必ず儲か', '絶対儲か', '確実に儲か', '100%稼', '誰でも稼げ', '誰でも簡単に稼', '月収100万', '不労所得',
  '絶対に勝て', '必ず勝て', '元本保証', 'ノーリスク', '業界No.1', '業界NO.1', '日本一', '世界初', '最安値保証',
];

// アフィリエイトリンクの判定（ASP ごとのドメイン）
export const AFFILIATE_DOMAINS = [
  { asp: 'A8.net', hosts: ['px.a8.net', 'a8.net'] },
  { asp: '楽天', hosts: ['hb.afl.rakuten.co.jp', 'room.rakuten.co.jp', 'a.r10.to', 'r10.to'] },
  { asp: 'Amazon', hosts: ['amzn.to', 'amzn.asia'] },
  { asp: 'もしもアフィリエイト', hosts: ['af.moshimo.com'] },
  { asp: 'バリューコマース', hosts: ['ck.jp.ap.valuecommerce.com'] },
];

// ステマ規制（2023年10月施行）で求められる広告である旨の表示
const PR_MARK = /(#PR|＃PR|【PR】|\[PR\]|\bPR\b|広告|プロモーション|アフィリエイト)/i;
const URL_RE = /https?:\/\/[^\s　]+/g;
const HASHTAG_RE = /[#＃][^\s#＃　]+/g;

export function findUrls(text) {
  return text.match(URL_RE) ?? [];
}

export function affiliateAspOf(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const { asp, hosts } of AFFILIATE_DOMAINS) {
    if (hosts.some((h) => host === h || host.endsWith(`.${h}`))) return asp;
  }
  if (/(^|\.)amazon\.co\.jp$/.test(host) && /[?&]tag=/.test(url)) return 'Amazon';
  return null;
}

// 見出しなどの丸写し検出用（連続一致の最大長）
export function longestCommonRun(a, b) {
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diagPrev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diagPrev + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diagPrev = tmp;
    }
  }
  return best;
}

/**
 * @param {{text: string, textX?: string, affiliate?: {asp?: string}}} post
 * @param {{blockedTerms?: string[], maxHashtags?: number, platforms?: string[]}} options
 */
export function checkPost(post, { blockedTerms = [], maxHashtags = 3, platforms = ['x', 'threads'] } = {}) {
  const errors = [];
  const warnings = [];
  const main = (post.text ?? '').trim();
  const forX = (post.textX ?? '').trim() || main;
  const counts = {};

  if (!main) errors.push('本文が空です');

  for (const name of platforms) {
    const p = PLATFORMS[name];
    if (!p) continue;
    const body = name === 'x' ? forX : main;
    const n = p.count(body);
    counts[name] = { n, max: p.max, unit: p.unit, over: n > p.max };
    if (n > p.max) errors.push(`${p.label} の文字数オーバー（${n}/${p.max}${p.unit}）`);
  }

  const texts = [...new Set([main, forX].filter(Boolean))];
  const all = texts.join('\n');
  const lower = all.toLowerCase();

  for (const term of blockedTerms) {
    if (term && lower.includes(term.toLowerCase())) errors.push(`非公開の固有名詞「${term}」が含まれています`);
  }
  for (const p of RISKY_PHRASES) {
    if (all.includes(p)) errors.push(`誇大・保証表現「${p}」が含まれています`);
  }

  const affiliateLinks = [];
  for (const text of texts) {
    const urls = findUrls(text);
    const aff = urls.map((u) => ({ url: u, asp: affiliateAspOf(u) })).filter((a) => a.asp);
    affiliateLinks.push(...aff);
    if (aff.length > 0 && !PR_MARK.test(text)) {
      errors.push('アフィリエイトリンクがあるのに「#PR」「広告」などの表示がありません（ステマ規制）');
    }
    const tags = text.match(HASHTAG_RE) ?? [];
    if (tags.length > maxHashtags) warnings.push(`ハッシュタグが多めです（${tags.length}個）`);
  }

  // リンクがなくても、アフィリエイト案件として登録した投稿は広告表示が必要
  if (post.affiliate?.asp && affiliateLinks.length === 0 && !texts.every((t) => PR_MARK.test(t))) {
    errors.push(`アフィリエイト案件（${post.affiliate.asp}）の投稿です。「#PR」「広告」などの表示を入れてください`);
  }
  if (affiliateLinks.length > 0 && !post.affiliate?.asp) {
    warnings.push(`アフィリエイトリンク（${affiliateLinks[0].asp}）があります。アフィリエイト欄に案件を登録してください`);
  }
  if (!/DM/i.test(all) && !post.affiliate?.asp) warnings.push('DM への誘導が入っていません');

  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
    counts,
    affiliateLinks,
  };
}
