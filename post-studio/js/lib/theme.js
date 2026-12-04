// 「今日のお題」と、Muse にそのまま貼れる指示文を作る。AI は使わない（テンプレート）。

export const THEME_TYPES = {
  se_diary: {
    label: 'SEの日常 × AI',
    goal: 'SE 歴20年の本人が、仕事や生活の中で AI をどう使ったか・何を感じたかを一人称で書く',
    rules: ['メモに書かれた出来事だけを使い、話を盛らない・数字を作らない', '勤務先・顧客・案件・同僚が特定できる情報は書かない'],
  },
  case_study: {
    label: '開発事例',
    goal: '自分が作ったアプリを「課題 → 作ったもの → 何が楽になったか」の流れで紹介する',
    rules: ['事例データに書かれた事実だけを使う', '顧客名・ブランド名・社名は書かない', '効果の数字は事例データにあるものだけ'],
  },
  trend_idea: {
    label: 'トレンド × アプリ案',
    goal: '最近の話題から「この流れなら、こんなアプリが作れる」という具体的なアプリ案を紹介する',
    rules: ['ニュース記事の文言を引用しない・媒体名や企業名を出さない', '誰の・どんな手間が・どう楽になるかを書く'],
  },
  wish_app: {
    label: 'こんなアプリあったらいいね',
    goal: '季節の行事や日常の困りごとから「こんなアプリがあったらいいな」というアイデアを紹介する',
    rules: ['読者が「あるある」と思える困りごとから入る'],
  },
  tips: {
    label: 'アプリ開発の豆知識',
    goal: 'アプリ開発を検討している中小企業・個人事業主向けの豆知識を1つ紹介する（PWA と Android アプリの違い、社内配布、小さく試作する進め方など）',
    rules: ['専門用語はかみ砕く'],
  },
  affiliate: {
    label: 'おすすめ紹介（PR）',
    goal: 'SE として実際に使っているツール・本・機材を、使った感想とともに紹介する',
    rules: ['冒頭か末尾に「#PR」を入れる', '実際に使った感想だけを書く。「最安」「誰でも」など根拠のない表現は使わない', '案件の禁止表現・必須表記を守る'],
  },
};

export const DEFAULT_SCHEDULE = {
  0: 'wish_app',
  1: 'se_diary',
  2: 'case_study',
  3: 'trend_idea',
  4: 'se_diary',
  5: 'case_study',
  6: 'tips',
};

export function dateKey(date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(date);
}

export function weekdayJst(date) {
  const [y, m, d] = dateKey(date).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function monthJst(date) {
  return Number(dateKey(date).split('-')[1]);
}

/**
 * 今日のお題を決める。
 * notes: [{id, text, usedAt?}]、cases: [{id, publishable, ...}]、posts: [{theme: {caseId}, createdAt}]
 */
export function planTheme({ date, schedule = DEFAULT_SCHEDULE, notes = [], cases = [], posts = [], seasonal = {}, cooldownDays = 10, forcedType }) {
  let type = forcedType ?? schedule[weekdayJst(date)] ?? 'wish_app';
  let note = null;
  let caseStudy = null;

  if (type === 'se_diary') {
    note = notes.find((n) => !n.usedAt) ?? null;
    // 未使用のメモがなければ体験談を作らないよう切り替え
    if (!note) type = 'wish_app';
  }
  if (type === 'case_study') {
    caseStudy = pickCase(cases, posts, date, cooldownDays);
    if (!caseStudy) type = 'tips';
  }
  return {
    date: dateKey(date),
    type,
    label: THEME_TYPES[type].label,
    note,
    caseStudy,
    seasonal: seasonal[String(monthJst(date))] ?? [],
  };
}

export function pickCase(cases, posts, date, cooldownDays) {
  const usable = cases.filter((c) => c.publishable);
  const lastUsed = new Map();
  for (const p of posts) {
    const id = p.theme?.caseId;
    if (id && (!lastUsed.has(id) || p.createdAt > lastUsed.get(id))) lastUsed.set(id, p.createdAt);
  }
  const sorted = [...usable].sort((a, b) => (lastUsed.get(a.id) ?? 0) - (lastUsed.get(b.id) ?? 0));
  const c = sorted[0];
  if (!c) return null;
  const last = lastUsed.get(c.id);
  if (last && (date.getTime() - last) / 86400000 < cooldownDays) return null;
  return c;
}

/** Muse に貼る指示文（文章用・画像用） */
export function buildMusePrompts(theme, profile, { affiliate } = {}) {
  const t = THEME_TYPES[theme.type];
  const lines = [
    `あなたは SNS の投稿文を書くアシスタントです。次の人物として、日本語で SNS 投稿を1本書いてください。`,
    '',
    `【人物】${profile.persona}`,
    '',
    `【今日のテーマ】${t.label}`,
    `【書く内容】${t.goal}`,
  ];
  if (theme.note) lines.push('', `【元にするメモ（本人の実体験）】`, theme.note.text);
  if (theme.caseStudy) {
    const c = theme.caseStudy;
    lines.push(
      '',
      '【紹介する事例（この内容だけを使う）】',
      `・タイトル: ${c.title}`,
      `・形態: ${c.platform}`,
      `・利用者: ${c.client}`,
      `・課題: ${c.problem}`,
      `・作ったもの: ${c.solution}`,
      `・主な機能: ${(c.features ?? []).join('、')}`,
    );
    if (c.results) lines.push(`・効果: ${c.results}`);
  }
  if ((theme.type === 'wish_app' || theme.type === 'trend_idea') && theme.seasonal.length) {
    lines.push('', `【季節の話題のヒント】${theme.seasonal.join('、')}`);
  }
  if (affiliate) {
    lines.push('', '【紹介する商品・サービス】', `・${affiliate.name}`);
    if (affiliate.points) lines.push(`・伝えたい点: ${affiliate.points}`);
    if (affiliate.ng) lines.push(`・使ってはいけない表現: ${affiliate.ng}`);
  }
  lines.push(
    '',
    '【守ること】',
    ...t.rules.map((r) => `・${r}`),
    '・冒頭1行で興味を引く（問いかけ・あるある・意外な事実）',
    '・専門用語はかみ砕く（PWA は「ホーム画面に追加できる Web アプリ」など）',
    '・「必ず」「絶対」「No.1」などの誇大表現を使わない',
    '・URL は入れない',
    `・最後に「${profile.cta}」の一文を入れる`,
    `・ハッシュタグは ${profile.hashtags.join(' ')} から2個まで`,
    '',
    '【長さ】',
    '・本文: 日本語で200〜300文字（Threads 用）',
    '・X 用の短い版も別に作る: 日本語で130文字以内',
  );

  const image = [
    `SNS 投稿用の画像を1枚作ってください。正方形（1:1）。`,
    `テーマ: ${t.label}${theme.caseStudy ? `「${theme.caseStudy.title}」` : theme.note ? `「${theme.note.text}」` : ''}`,
    '雰囲気: 落ち着いた配色、清潔感、スマホで見て分かりやすいシンプルな構図。',
    '画像の中に文字を入れる場合は短く、日本語の誤字がないように。',
    '実在の人物・有名キャラクター・企業ロゴ・実在の商品パッケージは描かない。',
  ];

  return { text: lines.join('\n'), image: image.join('\n') };
}
