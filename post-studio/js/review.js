// Claude による精査（文章・画像・規約）。API キーは端末内に保存したものを使い、ブラウザから直接呼ぶ。

import Anthropic from '../vendor/anthropic-sdk.js';
import { THEME_TYPES } from './lib/theme.js';

const CATEGORIES = [
  '誤字・表現', '読みやすさ', 'コンセプト', '事実', '守秘', '景品表示法', 'ステマ規制',
  '著作権・肖像権', '商標', 'SNS規約', 'ASP規約', '画像',
];

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ok', 'check', 'ng'], description: 'ok=問題なし / check=人の判断が必要 / ng=直すまで投稿不可' },
    summary: { type: 'string', description: '全体の評価を2〜3文で' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['ng', 'check', 'tip'] },
          category: { type: 'string', enum: CATEGORIES },
          location: { type: 'string', description: '該当箇所（本文の引用、X版、画像1 など）' },
          problem: { type: 'string' },
          suggestion: { type: 'string', description: '具体的な直し方' },
        },
        required: ['severity', 'category', 'location', 'problem', 'suggestion'],
        additionalProperties: false,
      },
    },
    revised_text: { type: 'string', description: '指摘を反映した本文（Threads / Bluesky 用）。直す必要がなければ元の本文のまま' },
    revised_text_x: { type: 'string', description: '指摘を反映した X 用の短い版（日本語1文字=2カウントで280以内）' },
  },
  required: ['verdict', 'summary', 'issues', 'revised_text', 'revised_text_x'],
  additionalProperties: false,
};

function systemPrompt(profile) {
  return `あなたは SNS 投稿の編集者・審査担当です。投稿者本人が Meta の Muse（生成 AI）で作った文章と画像を、投稿前に精査します。

# 投稿者
${profile.persona}

# アカウントの目的
アプリ（PWA / Android アプリ）制作の相談を DM で受けること。アフィリエイトの紹介投稿もある。

# 見ること
1. 誤字・表現: 誤字脱字、不自然な日本語、AI が書いたような決まり文句
2. 読みやすさ: 冒頭1行で興味を引けるか、改行、長さ、絵文字の量
3. コンセプト: 「SE 歴20年が AI を使ってアプリを作る」人物像とずれていないか、売り込みすぎていないか
4. 事実: 渡された「元にした事実」（ネタ帳・事例）にない出来事や数字を書いていないか。Muse が話を盛っていないか
5. 守秘: 勤務先・顧客・案件・同僚が特定できる情報
6. 景品表示法: 優良誤認・有利誤認（根拠のない「最安」「No.1」「誰でも」「今だけ」）、健康・美容の効果効能、収入の誇張
7. ステマ規制: 広告・アフィリエイトなのに「#PR」「広告」などの表示がない、または分かりにくい位置にある
8. 著作権・肖像権・商標: 他人の文章の引用、実在人物、キャラクター、他社ロゴ・商標の使い方
9. SNS規約: スパム的な表現、過剰なハッシュタグ、誤解を招く誘導
10. ASP規約: 渡された案件の禁止表現・必須表記。楽天・A8.net の一般的な禁止事項（価格の断定、公式と誤認させる表現など）
11. 画像: 実在の人物・有名キャラクター・他社ロゴや商品デザインへの類似、画像内の文字の誤字、本文との食い違い、個人情報や社内画面の写り込み、スマホでの見やすさ

# 判定
- ng: 法令・規約違反のおそれ、守秘違反、事実でない内容 → 直すまで投稿させない
- check: 違反とは言い切れないが本人が判断すべきもの
- tip: より良くするための提案
- 断定できない法令判断は check にし、「〜のおそれ」と書く。指摘がなければ issues は空でよい

# 修正版
revised_text と revised_text_x には、ng と check の指摘を反映した文章を書く。投稿者の言い回しと内容はできるだけ残し、事実を足さない。`;
}

// 長辺 1568px・JPEG に縮小して base64 に（送信量とトークンを抑える）
export async function imageToBase64(blob, maxEdge = 1568) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  return { media_type: 'image/jpeg', data: dataUrl.split(',')[1] };
}

export function buildReviewInput({ post, theme, note, caseStudy, machine }) {
  const facts = [];
  if (note) facts.push(`ネタ帳のメモ（本人の実体験）: ${note.text}`);
  if (caseStudy) {
    const { publishable, id, ...rest } = caseStudy;
    facts.push(`開発事例データ: ${JSON.stringify(rest)}`);
  }
  const parts = [
    `# 投稿テーマ\n${theme ? `${theme.label}（${THEME_TYPES[theme.type]?.goal ?? ''}）` : '指定なし'}`,
    `# 元にした事実\n${facts.length ? facts.join('\n') : 'なし（体験談・数字・事例が書かれていたら事実確認が必要）'}`,
    `# 本文（Threads / Bluesky 用）\n${post.text}`,
    `# X 用の短い版\n${post.textX || '（なし。本文をそのまま X に使う）'}`,
  ];
  if (post.affiliate?.asp) {
    parts.push(
      `# アフィリエイト\nASP: ${post.affiliate.asp}\n案件: ${post.affiliate.program || '未記入'}\n案件の条件・メモ: ${post.affiliate.memo || 'なし'}`,
    );
  }
  parts.push(
    `# 機械チェックの結果（参考）\nエラー: ${machine.errors.join(' / ') || 'なし'}\n注意: ${machine.warnings.join(' / ') || 'なし'}`,
  );
  return parts.join('\n\n');
}

export async function reviewPost({ apiKey, profile, model, effort, post, images, theme, note, caseStudy, machine }) {
  if (!apiKey) throw new Error('設定画面で Claude の API キーを登録してください');
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

  const content = [];
  for (const [i, img] of images.entries()) {
    content.push({ type: 'text', text: `画像${i + 1}:` });
    content.push({ type: 'image', source: { type: 'base64', ...(await imageToBase64(img.blob)) } });
  }
  content.push({ type: 'text', text: buildReviewInput({ post, theme, note, caseStudy, machine }) });

  const response = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    // 安全分類器が誤って拒否した場合は、サーバー側で別モデルに切り替えて続行する
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort, format: { type: 'json_schema', schema: REVIEW_SCHEMA } },
    system: systemPrompt(profile),
    messages: [{ role: 'user', content }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(`精査が拒否されました（${response.stop_details?.category ?? '理由不明'}）`);
  }
  if (response.stop_reason === 'max_tokens') throw new Error('精査結果が途中で途切れました。もう一度試してください');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { ...JSON.parse(text), model: response.model, at: Date.now() };
}

export function explainApiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'API キーが正しくありません（設定画面で確認してください）';
  if (err instanceof Anthropic.RateLimitError) return '利用上限に達しました。少し待ってから試してください';
  if (err instanceof Anthropic.APIConnectionError) return 'インターネットに接続できません';
  if (err instanceof Anthropic.APIError) return `Claude API エラー（${err.status}）: ${err.message}`;
  return err.message ?? String(err);
}
