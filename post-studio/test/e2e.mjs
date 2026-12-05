// 実ブラウザでの通し確認（Claude API はモック）: node test/e2e.mjs <出力ディレクトリ>
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.argv[2] ?? '.';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(ROOT, p === '/' ? 'index.html' : p);
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0);
const base = `http://localhost:${server.address().port}/`;

const executablePath = process.env.CHROMIUM ?? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome';
const browser = await chromium.launch({ executablePath });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

let apiRequest;
await page.route('https://api.anthropic.com/**', async (route) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  apiRequest = route.request().postDataJSON();
  const review = {
    verdict: 'check',
    summary: '読みやすいが、数字の根拠を確認してください。',
    issues: [{ severity: 'check', category: '事実', location: '作業が半分に', problem: 'メモにない数字です', suggestion: '数字を削るか、実際の数字にする' }],
    revised_text: '議事録まとめ、AI に任せたら一瞬でした。\nこういう仕組み、アプリにもできます。\n気軽に DM ください📩 #AI活用',
    revised_text_x: '議事録まとめを AI に任せたら一瞬。アプリにもできます。DM ください📩',
  };
  await route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({
    id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_details: null,
    content: [{ type: 'text', text: JSON.stringify(review) }], usage: { input_tokens: 1, output_tokens: 1 },
  }) });
});

const step = async (name, fn) => {
  await fn();
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
  console.log('ok', name);
};

await step('01-home', async () => {
  await page.goto(base);
  await page.getByRole('heading', { name: '今日のルーチン' }).waitFor();
  if ((await page.title()) !== 'SNS Post Studio') throw new Error('タイトルが違う');
  for (const t of ['Muse で作る', 'Claude で精査', '投稿前下書きに保存', '手動で投稿']) await page.getByRole('heading', { name: t }).waitFor();
});

// ネタ帳に1件追加 → お題を「SEの日常」に
await step('02-notes', async () => {
  await page.goto(`${base}#/notes`);
  await page.locator('textarea').fill('定例会議の議事録を AI に要約させたら、まとめる時間がほぼゼロになった');
  await page.getByRole('button', { name: '追加' }).click();
  await page.getByText('未使用').waitFor();
});

await step('03-theme', async () => {
  await page.goto(base);
  await page.getByLabel('お題を変える').selectOption('se_diary');
  await page.getByText('📝 ネタ帳').waitFor();
  await page.getByRole('button', { name: '📋 文章用をコピー' }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  if (!clip.includes('議事録')) throw new Error('指示文にメモが入っていない: ' + clip.slice(0, 300) + ' toast=' + (await page.locator('.toast').allTextContents()) + errors);
});

await step('03b-pr-theme', async () => {
  await page.getByLabel('お題を変える').selectOption('affiliate');
  const name = page.getByPlaceholder('商品・サービス名');
  await name.click();
  await page.keyboard.type('静音キーボード', { delay: 120 }); // 途中で再描画が走ってもフォーカスが外れないこと
  await page.waitForTimeout(400);
  if ((await name.inputValue()) !== '静音キーボード') throw new Error('入力中にフォーカスが外れた');
  await page.getByRole('button', { name: '📋 文章用をコピー' }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  if (!clip.includes('静音キーボード') || !clip.includes('#PR')) throw new Error('PR の指示文が違う');
  await page.getByLabel('お題を変える').selectOption('se_diary');
  await page.getByRole('button', { name: '📋 文章用をコピー' }).click();
});

// Muse で作った文章をコピーした想定 → 貼り付けて取り込む
await step('04-import', async () => {
  await page.evaluate(() => navigator.clipboard.writeText('議事録のまとめ、AI に任せたら作業が半分になりました。\nJ:COM の現場でも使えそう。\nDM ください #AI活用'));
  await page.getByRole('button', { name: '📋 貼り付けて取り込む' }).click();
  await page.locator('#s-review').waitFor();
  if (!(await page.locator('textarea').first().inputValue()).includes('議事録')) throw new Error('貼り付けが取り込まれていない');
  await page.locator('input[type=file]').setInputFiles(path.join(ROOT, 'icons/icon-512.png'));
  await page.locator('.image-grid img').first().waitFor();
  await page.getByText('非公開の固有名詞「J:COM」').waitFor();
  if (!(await page.getByRole('button', { name: '投稿前下書きに保存' }).isDisabled())) throw new Error('エラーがあるのに保存できてしまう');
});

await step('05-review', async () => {
  await page.locator('textarea').first().fill('議事録のまとめ、AI に任せたら作業が半分になりました。\nDM ください #AI活用');
  await page.waitForTimeout(600); // 自動保存を待つ
  await page.evaluate(async () => {
    const { setSetting } = await import('./js/db.js');
    await setSetting('apiKey', 'sk-ant-test');
  });
  await page.reload();
  await page.getByRole('button', { name: 'Claude で精査する' }).click();
  await page.getByText('⚠️ 要確認').first().waitFor({ timeout: 15000 }).catch(async (e) => {
    console.error('toast:', await page.locator('.toast').allTextContents(), errors, 'api called:', Boolean(apiRequest));
    await page.screenshot({ path: path.join(OUT, 'fail.png'), fullPage: true });
    throw e;
  });
  await page.getByText('メモにない数字です').waitFor();
  if (!apiRequest.messages[0].content.some((c) => c.type === 'image')) throw new Error('画像が送られていない');
  if (!JSON.stringify(apiRequest).includes('定例会議')) throw new Error('ネタ帳の事実が送られていない');
  if (apiRequest.fallbacks !== 'default' || apiRequest.model !== 'claude-opus-5-5') throw new Error('リクエスト設定が違う');
  // 修正版を反映 → 内容が変わったので再精査
  await page.getByRole('button', { name: 'これを反映' }).first().click();
  await page.getByText('精査のあとに内容が変わりました').waitFor();
  await page.getByRole('button', { name: 'Claude で精査する' }).click();
  await page.locator('.stepper a.done').nth(1).waitFor();
});

// ホームに戻ると ③ が「いまここ」になり、そのまま保存できる
await step('06-home-save', async () => {
  await page.goto(base);
  await page.locator('.step-card.is-current h2', { hasText: '投稿前下書きに保存' }).waitFor();
  await page.getByRole('button', { name: '投稿前下書きに保存' }).click();
  await page.locator('.step-card.is-current h2', { hasText: '手動で投稿' }).waitFor();
  await page.locator('.pf-row', { hasText: 'Threads' }).waitFor();
  const order = await page.locator('.pf-row').allTextContents();
  if (!order[0].startsWith('Threads')) throw new Error('Threads が先頭にない');
});

await step('07-posted', async () => {
  await page.locator('.pf-row', { hasText: 'Threads' }).click();
  await page.getByRole('button', { name: '共有して投稿' }).first().waitFor();
  page.once('dialog', (d) => d.accept('https://www.threads.net/@me/post/1'));
  await page.getByRole('button', { name: '投稿した ✓' }).first().click();
  await page.getByText('https://www.threads.net/@me/post/1').waitFor();
  await page.goto(base);
  await page.getByText('今日の投稿は完了です').waitFor();
  if ((await page.locator('.streak b').textContent()) !== '1') throw new Error('連続日数が違う');
});

await step('08-settings-backup', async () => {
  await page.goto(`${base}#/settings`);
  await page.locator('.pf-check', { hasText: 'Threads' }).waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'バックアップを保存' }).click()]);
  const data = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  if (data.posts.length !== 1 || data.images.length !== 1 || !data.images[0].dataUrl.startsWith('data:image/png')) throw new Error('バックアップの中身が違う');
  if (JSON.stringify(data).includes('sk-ant-test')) throw new Error('API キーがバックアップに入っている');
  const note = data.notes.find((n) => n.text.includes('定例会議'));
  if (!note?.usedAt) throw new Error('使ったネタ帳が使用済みになっていない');
});

await step('09-dark', async () => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(base);
  await page.getByRole('heading', { name: '今日のルーチン' }).waitFor();
});

// 共有シート（Muse → このアプリ）: Service Worker が受け取り、下書きになる
await step('10-share-target', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p2 = await ctx.newPage();
  p2.on('pageerror', (e) => errors.push(e.message));
  await p2.goto(base);
  await p2.evaluate(() => navigator.serviceWorker.ready);
  await p2.reload();
  await p2.waitForFunction(() => navigator.serviceWorker.controller);
  await p2.evaluate(async () => {
    const png = await (await fetch('icons/icon-192.png')).blob();
    const form = Object.assign(document.createElement('form'), { method: 'POST', action: './share-target', enctype: 'multipart/form-data' });
    const text = Object.assign(document.createElement('input'), { name: 'text', value: 'Muse から共有したテスト投稿 DM ください' });
    const file = Object.assign(document.createElement('input'), { type: 'file', name: 'images' });
    const dt = new DataTransfer();
    dt.items.add(new File([png], 'muse.png', { type: 'image/png' }));
    file.files = dt.files;
    form.append(text, file);
    document.body.append(form);
    form.submit();
  });
  await p2.locator('#s-review').waitFor();
  if (!(await p2.locator('textarea').first().inputValue()).includes('Muse から共有')) throw new Error('共有の本文が入っていない');
  await p2.locator('.image-grid img').first().waitFor();
  await p2.screenshot({ path: path.join(OUT, '10b-share-target-editor.png'), fullPage: true });
  await ctx.close();
});

await browser.close();
server.close();
const real = errors.filter((e) => !/serviceWorker|Service Worker/i.test(e));
if (real.length) {
  console.error('ブラウザのエラー:', real);
  process.exit(1);
}
console.log('e2e: all ok');
