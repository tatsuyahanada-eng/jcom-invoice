// 投稿の直前まで（自動投稿はしない）: 共有シートで SNS アプリに渡す・本文コピー・画像保存・投稿画面を開く

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export function imageFile(image, index = 0) {
  const ext = EXT[image.type] ?? 'png';
  return new File([image.blob], image.name || `post-image-${index + 1}.${ext}`, { type: image.type });
}

export function canShareFiles(files) {
  return Boolean(navigator.canShare && navigator.share && navigator.canShare({ files }));
}

// スマホの共有シートを開く（X・Threads・Instagram などのアプリを選ぶと、画像と本文が入った状態で投稿画面が開く）
export async function shareToApp({ text, images }) {
  const files = images.map(imageFile);
  // 多くの SNS アプリは本文を受け取らないことがあるので、先にクリップボードへも入れておく
  await copyText(text).catch(() => {});
  if (files.length && canShareFiles(files)) {
    await navigator.share({ files, text });
    return 'files';
  }
  if (navigator.share) {
    await navigator.share({ text });
    return 'text';
  }
  throw new Error('この端末では共有シートを使えません。本文コピーと画像保存を使ってください');
}

export async function copyText(text) {
  await navigator.clipboard.writeText(text);
}

export function downloadImage(image, index = 0) {
  const file = imageFile(image, index);
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// 画像は添付できないので、文章だけの投稿か、画像を後から手で添付する場合に使う
export const composeUrl = {
  x: (text) => `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
  threads: (text) => `https://www.threads.net/intent/post?text=${encodeURIComponent(text)}`,
  bluesky: (text) => `https://bsky.app/intent/compose?text=${encodeURIComponent(text)}`,
};
