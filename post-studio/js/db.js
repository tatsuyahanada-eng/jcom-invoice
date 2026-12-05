// 端末内の保存（IndexedDB）。投稿・画像・ネタ帳・事例・設定はすべてこの端末の中だけに保存する。

const DB_NAME = 'post-studio';
const DB_VERSION = 1;
export const STORES = ['posts', 'images', 'notes', 'cases', 'settings'];

let dbPromise;

export function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const posts = db.createObjectStore('posts', { keyPath: 'id' });
      posts.createIndex('status', 'status');
      posts.createIndex('updatedAt', 'updatedAt');
      const images = db.createObjectStore('images', { keyPath: 'id' });
      images.createIndex('postId', 'postId');
      db.createObjectStore('notes', { keyPath: 'id' });
      db.createObjectStore('cases', { keyPath: 'id' });
      db.createObjectStore('settings', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  return (await openDb()).transaction(name, mode).objectStore(name);
}

export const db = {
  async get(name, key) {
    return done((await store(name)).get(key));
  },
  async all(name) {
    return done((await store(name)).getAll());
  },
  async byIndex(name, index, value) {
    return done((await store(name)).index(index).getAll(value));
  },
  async put(name, value) {
    await done((await store(name, 'readwrite')).put(value));
    return value;
  },
  async delete(name, key) {
    return done((await store(name, 'readwrite')).delete(key));
  },
  async clear(name) {
    return done((await store(name, 'readwrite')).clear());
  },
};

export const newId = () => crypto.randomUUID();

// ---- 設定 ----

export async function getSetting(key, fallback) {
  const row = await db.get('settings', key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  return db.put('settings', { key, value });
}

// ---- 投稿 ----

export function emptyPost(partial = {}) {
  const now = Date.now();
  return {
    id: newId(),
    createdAt: now,
    updatedAt: now,
    status: 'draft', // draft → reviewed → ready → posted
    routineDate: null, // 毎日のルーチンの投稿なら、その日付（YYYY-MM-DD）
    theme: null, // { type, label, noteId, caseId }
    source: null, // { from: 'share' | 'paste' | 'manual', url, title }
    text: '',
    textX: '',
    imageIds: [],
    review: null,
    affiliate: { asp: '', program: '', memo: '' },
    posted: {}, // { x: { url, at }, threads: {...} }
    memo: '',
    ...partial,
  };
}

export function savePost(post) {
  return db.put('posts', { ...post, updatedAt: Date.now() });
}

export async function deletePost(post) {
  for (const id of post.imageIds) await db.delete('images', id);
  await db.delete('posts', post.id);
}

export async function addImage(postId, blob, name = '') {
  const image = { id: newId(), postId, blob, type: blob.type || 'image/png', name, createdAt: Date.now() };
  await db.put('images', image);
  return image;
}

// ---- バックアップ（画像は data URL にして1つの JSON にまとめる） ----

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function exportAll() {
  const out = { app: 'post-studio', version: 1, exportedAt: new Date().toISOString() };
  for (const name of STORES) {
    const rows = await db.all(name);
    out[name] =
      name === 'images'
        ? await Promise.all(rows.map(async ({ blob, ...rest }) => ({ ...rest, dataUrl: await blobToDataUrl(blob) })))
        : name === 'settings'
          ? rows.filter((r) => r.key !== 'apiKey') // API キーはバックアップに含めない
          : rows;
  }
  return out;
}

export async function importAll(data) {
  if (data?.app !== 'post-studio') throw new Error('Post Studio のバックアップファイルではありません');
  for (const name of STORES) {
    for (const row of data[name] ?? []) {
      if (name === 'images') {
        const { dataUrl, ...rest } = row;
        const blob = await (await fetch(dataUrl)).blob();
        await db.put('images', { ...rest, blob });
      } else {
        await db.put(name, row);
      }
    }
  }
}
