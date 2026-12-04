import { test } from 'node:test';
import assert from 'node:assert/strict';

import { xWeightedLength } from '../js/lib/textlen.js';
import { checkPost, affiliateAspOf } from '../js/lib/compliance.js';
import { planTheme, buildMusePrompts, dateKey } from '../js/lib/theme.js';

const good = { text: '紙の日報、まだ手書きですか？\nスマホで入力して自動集計するアプリ、作れます。\nDMでご相談ください📩 #PWA' };

test('X の文字数: 日本語=2, 英数=1, URL=23', () => {
  assert.equal(xWeightedLength('abcあ'), 5);
  assert.equal(xWeightedLength('https://example.com/a/very/long/path'), 23);
});

test('問題のない投稿はチェックを通る', () => {
  const r = checkPost(good);
  assert.equal(r.ok, true, r.errors.join(','));
  assert.equal(r.counts.x.over, false);
});

test('NG ワード・誇大表現・文字数オーバーを弾く', () => {
  const r = checkPost({ text: 'J:COM向けに作った。必ず儲かる！DM' + 'あ'.repeat(500) }, { blockedTerms: ['J:COM'] });
  const all = r.errors.join('\n');
  assert.match(all, /J:COM/);
  assert.match(all, /必ず儲か/);
  assert.match(all, /X の文字数/);
  assert.match(all, /Threads の文字数/);
});

test('X 用の短い版があれば X はそちらで数える', () => {
  const r = checkPost({ text: 'あ'.repeat(200) + 'DM', textX: '短い版 DM' });
  assert.equal(r.counts.x.over, false);
  assert.equal(r.ok, true);
});

test('アフィリエイトリンクの ASP 判定', () => {
  assert.equal(affiliateAspOf('https://px.a8.net/svt/ejp?a8mat=XXXX'), 'A8.net');
  assert.equal(affiliateAspOf('https://room.rakuten.co.jp/room_abc/123'), '楽天');
  assert.equal(affiliateAspOf('https://www.amazon.co.jp/dp/B000?tag=me-22'), 'Amazon');
  assert.equal(affiliateAspOf('https://www.amazon.co.jp/dp/B000'), null);
  assert.equal(affiliateAspOf('not a url'), null);
});

test('アフィリエイトリンクに PR 表記がなければ不合格（ステマ規制）', () => {
  const ng = checkPost({ text: 'このキーボード最高 https://px.a8.net/svt/ejp?a8mat=X', affiliate: { asp: 'A8.net' } });
  assert.equal(ng.ok, false);
  assert.match(ng.errors.join(), /ステマ/);
  const ok = checkPost({ text: '#PR このキーボード最高 https://px.a8.net/svt/ejp?a8mat=X', affiliate: { asp: 'A8.net' } });
  assert.equal(ok.ok, true, ok.errors.join());
});

test('リンクなしでもアフィリエイト案件として登録した投稿は PR 表記が必要', () => {
  const r = checkPost({ text: '楽天ROOMに載せた愛用マウスの話', affiliate: { asp: '楽天ROOM' } });
  assert.equal(r.ok, false);
  const ok = checkPost({ text: '【PR】楽天ROOMに載せた愛用マウスの話', affiliate: { asp: '楽天ROOM' } });
  assert.equal(ok.ok, true);
});

test('アフィリエイトリンクがあるのに案件未登録なら注意', () => {
  const r = checkPost({ text: '#PR いい本 https://a.r10.to/abc DM' });
  assert.match(r.warnings.join(), /案件を登録/);
});

const cases = [{ id: 'c1', publishable: true, title: '経費精算フォーム', platform: 'Web', client: '現場', problem: 'p', solution: 's', features: ['f'] }];

test('お題: 曜日・ネタ帳・事例の切り替え', () => {
  const mon = new Date('2026-12-07T12:00:00+09:00');
  const tue = new Date('2026-12-08T12:00:00+09:00');
  assert.equal(planTheme({ date: mon, notes: [] }).type, 'wish_app');
  const t1 = planTheme({ date: mon, notes: [{ id: 'n1', text: '議事録をAIで要約', usedAt: 1 }, { id: 'n2', text: '日報' }] });
  assert.equal(t1.type, 'se_diary');
  assert.equal(t1.note.id, 'n2');
  assert.equal(planTheme({ date: tue, cases }).caseStudy.id, 'c1');
  const recent = [{ theme: { caseId: 'c1' }, createdAt: tue.getTime() - 86400000 }];
  assert.equal(planTheme({ date: tue, cases, posts: recent }).type, 'tips');
  assert.equal(dateKey(new Date('2026-12-06T16:00:00Z')), '2026-12-07');
});

test('Muse 用の指示文に事例・ルール・CTA が入る', () => {
  const tue = new Date('2026-12-08T12:00:00+09:00');
  const theme = planTheme({ date: tue, cases });
  const p = buildMusePrompts(theme, { persona: 'SE歴20年', cta: 'DMください', hashtags: ['#PWA'] });
  assert.match(p.text, /経費精算フォーム/);
  assert.match(p.text, /DMください/);
  assert.match(p.text, /事例データに書かれた事実だけ/);
  assert.match(p.image, /企業ロゴ/);
  const aff = buildMusePrompts({ ...theme, type: 'affiliate', caseStudy: null }, { persona: 'x', cta: 'y', hashtags: [] }, { affiliate: { name: 'キーボード', ng: '最安' } });
  assert.match(aff.text, /#PR/);
  assert.match(aff.text, /最安/);
});
