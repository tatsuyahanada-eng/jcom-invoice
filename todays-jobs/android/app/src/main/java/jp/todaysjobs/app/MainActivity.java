package jp.todaysjobs.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.ContentUris;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.pdf.PdfDocument;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.CalendarContract;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;


import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.Callable;

/**
 * Today's Jobs: assets 内のWebアプリをWebViewで表示するだけの薄いラッパー。
 * - 地図/電話/SMS/他アプリへのリンクは端末の対応アプリで開く
 * - Googleカレンダーの認可は端末標準のGoogleログイン(play-services-auth)を使い、JSへ橋渡しする
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/assets/www/index.html";
    private static final int REQ_CAL = 1002;
    private static final int REQ_PHOTO = 1003;
    private static final int REQ_PICK = 1004;
    private static final int REQ_TEXT = 1005;
    private String pendingPhotoCb;
    private String pendingTextCb;
    private String pendingPhotoName;
    private File pendingPhotoFile;

    private WebView web;
    private Runnable pendingAfterPermission;
    private String pendingPermissionCallbackId;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setNavigationBarColor(0xFF122136);
        getWindow().setStatusBarColor(0xFF122136);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setTextZoom(100);

        web.addJavascriptInterface(new Bridge(), "TJNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("https".equals(uri.getScheme()) && HOST.equals(uri.getHost())) return false;
                openExternal(uri.toString());
                return true;
            }
        });

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(START_URL);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("(window.__tjBack ? window.__tjBack() : false)", value -> {
            if (!"true".equals(value)) MainActivity.super.onBackPressed();
        });
    }

    /* ---------- 外部アプリ起動 ---------- */

    private void openExternal(String url) {
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.startsWith("file:") || lower.startsWith("content:")
                || lower.startsWith("javascript:") || lower.startsWith("data:")) {
            return;
        }
        Intent intent = null;
        try {
            if (lower.startsWith("intent:")) {
                intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                intent.setComponent(null);
                intent.setSelector(null);
            } else {
                intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            }
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            // アプリ未インストール: intent: に付いているブラウザ用URLがあればそちらを開く
            String fb = intent != null ? intent.getStringExtra("browser_fallback_url") : null;
            if (fb != null && fb.toLowerCase(Locale.ROOT).startsWith("http")) openExternal(fb);
            else toast("開けるアプリが見つかりません");
        } catch (Exception e) {
            toast("開けませんでした");
        }
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    /* ---------- JSから呼ばれるブリッジ ---------- */

    private class Bridge {
        @JavascriptInterface
        public boolean hasCalendarPermission() {
            return checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
        }

        /** 端末に同期されているカレンダーの一覧（JSON配列）を返す */
        @JavascriptInterface
        public void listCalendars(final String callbackId) {
            deviceCall(callbackId, MainActivity.this::doListCalendars);
        }

        /** 指定日（yyyy-MM-dd）の予定（JSON配列）を返す。idsJson が空配列なら表示中の全カレンダー */
        @JavascriptInterface
        public void queryEvents(final String callbackId, final String date, final String idsJson) {
            deviceCall(callbackId, () -> doQueryEvents(date, idsJson));
        }

        /** カレンダーが見つからないとき用：端末の「アカウントの同期」設定を開く（同期がオフだと端末のカレンダーに予定が入らない） */
        @JavascriptInterface
        public void openSyncSettings() {
            runOnUiThread(() -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_SYNC_SETTINGS)); return; } catch (Exception ignored) { }
                try { startActivity(new Intent(android.provider.Settings.ACTION_SETTINGS)); } catch (Exception e) { toast("設定を開けませんでした"); }
            });
        }

        /** Googleカレンダーアプリを開く（初回の同期を始めてもらうため）。無ければPlayストアのページ */
        @JavascriptInterface
        public void openCalendarApp() {
            runOnUiThread(() -> {
                Intent i = getPackageManager().getLaunchIntentForPackage("com.google.android.calendar");
                try {
                    if (i != null) { startActivity(i); return; }
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.google.android.calendar")));
                } catch (Exception e) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=com.google.android.calendar"))); } catch (Exception ignored) { toast("開けませんでした"); }
                }
            });
        }

        /** 標準のカメラで写真を撮り、指定したファイル名（空ならTJ_日付_時刻）で端末のPictures/TodaysJobsに保存する */
        @JavascriptInterface
        public void takePhoto(final String callbackId, final String name) {
            runOnUiThread(() -> startPhoto(callbackId, name));
        }

        /** 端末内の画像（領収書など）を選んで、指定したファイル名でPictures/TodaysJobsに取り込む（標準のファイル選択。権限は不要） */
        @JavascriptInterface
        public void pickPhoto(final String callbackId, final String name) {
            runOnUiThread(() -> startPick(callbackId, name));
        }

        /** バックアップの復元用：標準のファイル選択でファイルを1つ選び、中身を文字列（UTF-8）で返す（権限は不要） */
        @JavascriptInterface
        public void pickText(final String callbackId) {
            runOnUiThread(() -> startPickText(callbackId));
        }

        /** 当日の写真（[{name, uri}]）をまとめてOneDriveなどへ送る。OneDriveアプリがあれば直接、なければ共有画面を出す */
        @JavascriptInterface
        public boolean sharePhotos(final String json) {
            try {
                JSONArray arr = new JSONArray(json);
                final ArrayList<Uri> uris = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    String u = o.optString("uri", "");
                    Uri uri = null;
                    if (!u.isEmpty()) uri = Uri.parse(u);
                    else if (Build.VERSION.SDK_INT >= 29) uri = findPhoto(o.optString("name", ""));
                    if (uri != null) uris.add(uri);
                }
                if (uris.isEmpty()) return false;
                runOnUiThread(() -> sendPhotos(uris));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** 売上のCSVなどを、共有シート（Drive・メール・ファイルへ保存など）で出力する */
        @JavascriptInterface
        public boolean shareFile(final String name, final String mime, final String base64) {
            try {
                byte[] data = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                File f = exportFile(name);
                try (FileOutputStream o = new FileOutputStream(f)) { o.write(data); }
                shareExport(f, mime);
                return true;
            } catch (Exception e) {
                runOnUiThread(() -> toast("出力できませんでした"));
                return false;
            }
        }

        /** 売上のPDFを作成して共有シートで出力する（json: {title, lines[], rows[[日付,案件,種別,金額]]}） */
        @JavascriptInterface
        public boolean sharePdf(final String name, final String json) {
            try {
                File f = exportFile(name);
                writeSalesPdf(f, new JSONObject(json));
                shareExport(f, "application/pdf");
                return true;
            } catch (Exception e) {
                runOnUiThread(() -> toast("PDFを作成できませんでした"));
                return false;
            }
        }
    }

    /* ---------- 写真（標準カメラで撮影 → ファイル名を付けて端末に保存） ---------- */

    private void startPhoto(String cb, String name) {
        try {
            File dir = new File(getCacheDir(), "photos");
            if (!dir.exists()) dir.mkdirs();
            pendingPhotoFile = File.createTempFile("cap", ".jpg", dir);
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".files", pendingPhotoFile);
            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            i.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            i.setClipData(ClipData.newRawUri("photo", uri));
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            pendingPhotoCb = cb;
            pendingPhotoName = name;
            startActivityForResult(i, REQ_PHOTO);
        } catch (ActivityNotFoundException e) {
            deliverResult(cb, null, "カメラアプリが見つかりません");
        } catch (Exception e) {
            deliverResult(cb, null, "カメラを起動できませんでした");
        }
    }

    private void startPick(String cb, String name) {
        try {
            Intent i = new Intent(Intent.ACTION_GET_CONTENT);
            i.setType("image/*");
            i.addCategory(Intent.CATEGORY_OPENABLE);
            pendingPhotoCb = cb;
            pendingPhotoName = name;
            startActivityForResult(Intent.createChooser(i, "取り込む画像を選択"), REQ_PICK);
        } catch (Exception e) {
            deliverResult(cb, null, "ファイルを選べませんでした");
        }
    }

    private void startPickText(String cb) {
        try {
            Intent i = new Intent(Intent.ACTION_GET_CONTENT);
            i.setType("*/*");
            i.addCategory(Intent.CATEGORY_OPENABLE);
            pendingTextCb = cb;
            startActivityForResult(Intent.createChooser(i, "バックアップファイルを選択"), REQ_TEXT);
        } catch (Exception e) {
            pendingTextCb = null;
            deliverResult(cb, null, "ファイルを選べませんでした");
        }
    }

    private void readPickedText(final String cb, final Uri uri) {
        new Thread(() -> {
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > 50 * 1024 * 1024) throw new Exception("too large");
                }
                deliverResult(cb, new String(out.toByteArray(), "UTF-8"), null);
            } catch (Exception e) {
                deliverResult(cb, null, "ファイルを読み込めませんでした");
            }
        }).start();
    }

    private Uri findPhoto(String name) {
        try (Cursor c = getContentResolver().query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                new String[]{MediaStore.Images.Media._ID},
                MediaStore.Images.Media.DISPLAY_NAME + "=? AND " + MediaStore.Images.Media.RELATIVE_PATH + " LIKE ?",
                new String[]{name, "Pictures/TodaysJobs%"}, null)) {
            if (c != null && c.moveToFirst()) return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, c.getLong(0));
        } catch (Exception ignored) { }
        return null;
    }

    private void sendPhotos(ArrayList<Uri> uris) {
        Intent send = new Intent(Intent.ACTION_SEND_MULTIPLE);
        send.setType("image/*");
        send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
        ClipData clip = ClipData.newRawUri("photos", uris.get(0));
        for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
        send.setClipData(clip);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            Intent od = new Intent(send);
            od.setPackage("com.microsoft.skydrive"); // OneDriveアプリがあれば、そのアップロード画面を直接開く
            startActivity(od);
            return;
        } catch (ActivityNotFoundException ignored) { }
        try {
            startActivity(Intent.createChooser(send, "写真をアップロード"));
        } catch (ActivityNotFoundException e) {
            toast("共有できるアプリがありません");
        }
    }

    private String photoBaseName(String name) {
        String n = name == null ? "" : name.trim().replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        if (n.toLowerCase(Locale.ROOT).endsWith(".jpg") || n.toLowerCase(Locale.ROOT).endsWith(".jpeg")) n = n.replaceAll("(?i)\\.jpe?g$", "");
        if (n.length() > 80) n = n.substring(0, 80);
        if (n.isEmpty()) n = "TJ_" + new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new java.util.Date());
        return n;
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_TEXT) {
            final String tcb = pendingTextCb;
            pendingTextCb = null;
            if (tcb == null) return;
            Uri u = (resultCode == RESULT_OK && data != null) ? data.getData() : null;
            if (u == null) deliverResult(tcb, null, "CANCELED");
            else readPickedText(tcb, u);
            return;
        }
        if (requestCode != REQ_PHOTO && requestCode != REQ_PICK) return;
        final String cb = pendingPhotoCb;
        File tmp = pendingPhotoFile;
        final String name = pendingPhotoName;
        pendingPhotoCb = null; pendingPhotoFile = null; pendingPhotoName = null;
        if (cb == null) return;
        final Uri picked = (requestCode == REQ_PICK && resultCode == RESULT_OK && data != null) ? data.getData() : null;
        if (requestCode == REQ_PICK) {
            if (picked == null) { deliverResult(cb, null, "CANCELED"); return; }
            tmp = null;
        } else if (resultCode != RESULT_OK || tmp == null || !tmp.exists() || tmp.length() == 0) {
            if (tmp != null) tmp.delete();
            deliverResult(cb, null, "CANCELED");
            return;
        }
        final File captured = tmp;
        new Thread(() -> {
            File f = captured;
            try {
                if (picked != null) {
                    File dir = new File(getCacheDir(), "photos");
                    if (!dir.exists()) dir.mkdirs();
                    f = File.createTempFile("pick", ".jpg", dir);
                    try (InputStream in = getContentResolver().openInputStream(picked); OutputStream out = new FileOutputStream(f)) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                }
                String base = photoBaseName(name);
                String saved;
                String where;
                String uriStr;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Images.Media.DISPLAY_NAME, base + ".jpg");
                    v.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                    v.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/TodaysJobs");
                    v.put(MediaStore.Images.Media.IS_PENDING, 1);
                    Uri u = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                    if (u == null) throw new Exception("insert failed");
                    try (InputStream in = new FileInputStream(f); OutputStream out = getContentResolver().openOutputStream(u)) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Images.Media.IS_PENDING, 0);
                    getContentResolver().update(u, done, null, null);
                    saved = base + ".jpg";
                    try (Cursor c = getContentResolver().query(u, new String[]{MediaStore.Images.Media.DISPLAY_NAME}, null, null, null)) {
                        if (c != null && c.moveToFirst() && c.getString(0) != null) saved = c.getString(0);
                    }
                    where = "Pictures/TodaysJobs";
                    uriStr = u.toString();
                } else {
                    File dir = new File(getExternalFilesDir(Environment.DIRECTORY_PICTURES), "TodaysJobs");
                    if (!dir.exists()) dir.mkdirs();
                    File dst = new File(dir, base + ".jpg");
                    int k = 1;
                    while (dst.exists()) dst = new File(dir, base + " (" + (k++) + ").jpg");
                    try (InputStream in = new FileInputStream(f); OutputStream out = new FileOutputStream(dst)) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                    saved = dst.getName();
                    where = "アプリ専用フォルダ（Pictures/TodaysJobs）";
                    uriStr = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", dst).toString();
                }
                f.delete();
                JSONObject o = new JSONObject();
                o.put("name", saved);
                o.put("where", where);
                o.put("uri", uriStr);
                deliverResult(cb, o.toString(), null);
            } catch (Exception e) {
                if (f != null) f.delete();
                deliverResult(cb, null, "写真を保存できませんでした");
            }
        }).start();
    }

    /* ---------- 売上の出力（CSV / PDF） ---------- */

    private File exportFile(String name) {
        File dir = new File(getCacheDir(), "exports");
        if (!dir.exists()) dir.mkdirs();
        String safe = name == null ? "export" : name.replaceAll("[^A-Za-z0-9._-]", "_");
        return new File(dir, safe);
    }

    private void shareExport(File f, String mime) {
        final Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".files", f);
        runOnUiThread(() -> {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.setClipData(ClipData.newRawUri("export", uri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try {
                startActivity(Intent.createChooser(send, "売上を出力"));
            } catch (ActivityNotFoundException e) {
                toast("共有できるアプリがありません");
            }
        });
    }

    private void writeSalesPdf(File out, JSONObject d) throws Exception {
        final int pw = 595, ph = 842, mx = 40, bottom = 800;
        PdfDocument doc = new PdfDocument();
        Paint title = new Paint(Paint.ANTI_ALIAS_FLAG);
        title.setTextSize(18f); title.setTypeface(Typeface.DEFAULT_BOLD);
        Paint body = new Paint(Paint.ANTI_ALIAS_FLAG);
        body.setTextSize(10.5f);
        Paint bold = new Paint(Paint.ANTI_ALIAS_FLAG);
        bold.setTextSize(10.5f); bold.setTypeface(Typeface.DEFAULT_BOLD);
        Paint right = new Paint(body); right.setTextAlign(Paint.Align.RIGHT);
        Paint line = new Paint(); line.setStrokeWidth(0.6f); line.setColor(0xFF888888);

        JSONArray lines = d.optJSONArray("lines");
        JSONArray rows = d.optJSONArray("rows");
        int pageNo = 1;
        PdfDocument.Page page = doc.startPage(new PdfDocument.PageInfo.Builder(pw, ph, pageNo).create());
        android.graphics.Canvas c = page.getCanvas();
        float y = 56;
        c.drawText(d.optString("title", "売上"), mx, y, title);
        y += 26;
        if (lines != null) {
            for (int i = 0; i < lines.length(); i++) { c.drawText(lines.optString(i), mx, y, i == 0 ? bold : body); y += 17; }
        }
        y += 8;
        c.drawLine(mx, y, pw - mx, y, line);
        y += 15;
        c.drawText("日付", mx, y, bold); c.drawText("案件", mx + 60, y, bold); c.drawText("種別", mx + 350, y, bold);
        right.setTypeface(Typeface.DEFAULT_BOLD); c.drawText("金額（税込）", pw - mx, y, right); right.setTypeface(Typeface.DEFAULT);
        y += 6; c.drawLine(mx, y, pw - mx, y, line); y += 14;
        if (rows != null) {
            for (int i = 0; i < rows.length(); i++) {
                if (y > bottom) {
                    c.drawText(String.valueOf(pageNo), pw / 2f, ph - 24, body);
                    doc.finishPage(page);
                    pageNo++;
                    page = doc.startPage(new PdfDocument.PageInfo.Builder(pw, ph, pageNo).create());
                    c = page.getCanvas();
                    y = 56;
                }
                JSONArray r = rows.optJSONArray(i);
                if (r == null) continue;
                c.drawText(r.optString(0), mx, y, body);
                String t = r.optString(1);
                int n = body.breakText(t, true, 280f, null);
                c.drawText(n < t.length() ? t.substring(0, n) + "…" : t, mx + 60, y, body);
                c.drawText(r.optString(2), mx + 350, y, body);
                c.drawText(r.optString(3), pw - mx, y, right);
                y += 16;
            }
        }
        c.drawText(String.valueOf(pageNo), pw / 2f, ph - 24, body);
        doc.finishPage(page);
        try (FileOutputStream o = new FileOutputStream(out)) { doc.writeTo(o); }
        doc.close();
    }

    /* ---------- 端末のカレンダー（CalendarContract） ---------- */

    private void deviceCall(final String callbackId, final Callable<String> job) {
        runOnUiThread(() -> withCalendarPermission(callbackId, () -> new Thread(() -> {
            try {
                deliverResult(callbackId, job.call(), null);
            } catch (Exception e) {
                deliverResult(callbackId, null, String.valueOf(e.getMessage()));
            }
        }).start()));
    }

    private void withCalendarPermission(String callbackId, Runnable action) {
        if (checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED) {
            action.run();
            return;
        }
        pendingAfterPermission = action;
        pendingPermissionCallbackId = callbackId;
        requestPermissions(new String[]{Manifest.permission.READ_CALENDAR}, REQ_CAL);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_CAL) return;
        Runnable action = pendingAfterPermission;
        String cb = pendingPermissionCallbackId;
        pendingAfterPermission = null;
        pendingPermissionCallbackId = null;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted && action != null) action.run();
        else if (cb != null) deliverResult(cb, null, "PERMISSION_DENIED");
    }

    private String doListCalendars() throws Exception {
        JSONArray out = new JSONArray();
        String[] proj = {
                CalendarContract.Calendars._ID,
                CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
                CalendarContract.Calendars.ACCOUNT_NAME,
                CalendarContract.Calendars.VISIBLE,
                CalendarContract.Calendars.CALENDAR_COLOR,
        };
        try (Cursor c = getContentResolver().query(CalendarContract.Calendars.CONTENT_URI, proj, null, null,
                CalendarContract.Calendars.ACCOUNT_NAME + ", " + CalendarContract.Calendars.CALENDAR_DISPLAY_NAME)) {
            while (c != null && c.moveToNext()) {
                JSONObject o = new JSONObject();
                o.put("id", c.getLong(0));
                o.put("name", c.getString(1));
                o.put("account", c.getString(2));
                o.put("visible", c.getInt(3) == 1);
                o.put("color", c.getInt(4));
                out.put(o);
            }
        }
        return out.toString();
    }

    private String doQueryEvents(String date, String idsJson) throws Exception {
        String[] ymd = date.split("-");
        Calendar cal = Calendar.getInstance();
        cal.clear();
        cal.set(Integer.parseInt(ymd[0]), Integer.parseInt(ymd[1]) - 1, Integer.parseInt(ymd[2]), 0, 0, 0);
        long dayStart = cal.getTimeInMillis();
        cal.add(Calendar.DAY_OF_MONTH, 1);
        long dayEnd = cal.getTimeInMillis();
        long margin = 14L * 60 * 60 * 1000; // 終日予定はUTC基準なので、前後に余裕を持って取得してから絞り込む

        StringBuilder sel = new StringBuilder();
        JSONArray ids = new JSONArray(idsJson == null || idsJson.isEmpty() ? "[]" : idsJson);
        if (ids.length() > 0) {
            sel.append(CalendarContract.Instances.CALENDAR_ID).append(" IN (");
            for (int i = 0; i < ids.length(); i++) {
                if (i > 0) sel.append(',');
                sel.append(ids.getLong(i));
            }
            sel.append(')');
        } else {
            sel.append(CalendarContract.Instances.VISIBLE).append("=1");
        }

        android.net.Uri.Builder b = CalendarContract.Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(b, dayStart - margin);
        ContentUris.appendId(b, dayEnd + margin);
        String[] proj = {
                CalendarContract.Instances.EVENT_ID,      // 0
                CalendarContract.Instances.TITLE,         // 1
                CalendarContract.Instances.BEGIN,         // 2
                CalendarContract.Instances.END,           // 3
                CalendarContract.Instances.ALL_DAY,       // 4
                CalendarContract.Instances.EVENT_LOCATION,// 5
                CalendarContract.Instances.DESCRIPTION,   // 6
                CalendarContract.Instances.SELF_ATTENDEE_STATUS, // 7
                CalendarContract.Instances.CALENDAR_DISPLAY_NAME, // 8
        };
        SimpleDateFormat utc = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        utc.setTimeZone(TimeZone.getTimeZone("UTC"));

        JSONArray out = new JSONArray();
        try (Cursor c = getContentResolver().query(b.build(), proj, sel.toString(), null,
                CalendarContract.Instances.BEGIN + " ASC")) {
            while (c != null && c.moveToNext()) {
                long begin = c.getLong(2);
                long end = c.getLong(3);
                boolean allDay = c.getInt(4) == 1;
                boolean declined = c.getInt(7) == CalendarContract.Attendees.ATTENDEE_STATUS_DECLINED; // 辞退した予定は、JS側で除外して件数を知らせる
                if (allDay) {
                    String from = utc.format(begin);
                    String to = utc.format(end); // 終了は翌日0時(UTC)
                    if (!(from.compareTo(date) <= 0 && date.compareTo(to) < 0)) continue;
                } else {
                    boolean overlaps = end > dayStart && begin < dayEnd;
                    boolean point = end <= begin && begin >= dayStart && begin < dayEnd;
                    if (!overlaps && !point) continue;
                }
                JSONObject o = new JSONObject();
                o.put("id", c.getLong(0) + "@" + begin);
                o.put("title", c.getString(1));
                o.put("start", begin);
                o.put("end", end);
                o.put("allDay", allDay);
                o.put("declined", declined);
                o.put("location", c.getString(5));
                o.put("description", c.getString(6));
                o.put("calendar", c.getString(8));
                out.put(o);
            }
        }
        return out.toString();
    }

    private void deliverResult(String id, String data, String error) {
        final String js = "window.__tjNativeResult(" + JSONObject.quote(id) + ","
                + (data == null ? "null" : JSONObject.quote(data)) + ","
                + (error == null ? "null" : JSONObject.quote(error)) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }
}
