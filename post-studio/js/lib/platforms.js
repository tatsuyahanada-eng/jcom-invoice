// 投稿先の SNS の一覧。投稿先を増やすときは、ここに1件足すだけで
// 文字数チェック・投稿ボタン・設定のチェックボックスに反映される。
// ブラウザと Node（テスト）の両方で読み込むので DOM は使わない。

import { xWeightedLength, graphemeLength } from './textlen.js';

// アイコンは各サービスのロゴを簡略化した線画（24×24、currentColor で描く）
const ICONS = {
  threads:
    '<path d="M17.6 9.4A6.6 6.6 0 1 0 18 15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
    '<path d="M18 12.9c-1.2-1.5-3.3-2-5.3-1.8-1.9.2-3.1 1.1-3 2.3.1 1.2 1.3 1.9 2.7 1.8 2.3-.1 3.4-2.2 3-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  x: '<path d="M4.5 4h4.2l10.8 16h-4.2z" fill="currentColor"/><path d="M18.8 4 5.2 20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  bluesky:
    '<path d="M12 11c-1.5-2.9-5.4-8.2-8-6.3-2.1 1.5.3 6.8 2.2 7.6-2.6.7-3.4 3.3-1.4 5 2.6 2.2 5.4-1 7.2-4.3 1.8 3.3 4.6 6.5 7.2 4.3 2-1.7 1.2-4.3-1.4-5 1.9-.8 4.3-6.1 2.2-7.6-2.6-1.9-6.5 3.4-8 6.3z" fill="currentColor"/>',
};

export const PLATFORMS = {
  threads: {
    label: 'Threads',
    max: 500,
    count: graphemeLength,
    unit: '文字',
    textKey: 'text',
    color: '#000000',
    icon: ICONS.threads,
    compose: (text) => `https://www.threads.net/intent/post?text=${encodeURIComponent(text)}`,
  },
  x: {
    label: 'X',
    max: 280,
    count: xWeightedLength,
    unit: 'カウント',
    textKey: 'textX', // 短い版があればそちらを使う
    color: '#000000',
    icon: ICONS.x,
    compose: (text) => `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
  },
  bluesky: {
    label: 'Bluesky',
    max: 300,
    count: graphemeLength,
    unit: '文字',
    textKey: 'text',
    color: '#1185fe',
    icon: ICONS.bluesky,
    compose: (text) => `https://bsky.app/intent/compose?text=${encodeURIComponent(text)}`,
  },
};

export const DEFAULT_PLATFORMS = ['threads', 'x'];

/** その SNS に投稿する本文（X は短い版があればそれ、なければ本文） */
export function bodyFor(post, name) {
  const key = PLATFORMS[name]?.textKey ?? 'text';
  return ((key !== 'text' && post[key]?.trim()) ? post[key] : post.text ?? '').trim();
}

/** 設定の並びに関係なく、一覧の順（Threads が先頭）に並べる */
export function orderPlatforms(names = DEFAULT_PLATFORMS) {
  return Object.keys(PLATFORMS).filter((k) => names.includes(k));
}

export function iconSvg(name, size = 20) {
  const p = PLATFORMS[name];
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" focusable="false">${p?.icon ?? ''}</svg>`;
}
