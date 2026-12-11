package com.ilongostan.com;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.DisplayCutout;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public class MainActivity extends Activity {
    private static final String VIRTUAL_HOST = "com.ilongostan.local";
    private static final String START_URL = "https://com.ilongostan.local/index.html";

    private WebView webView;
    private ExecutorService executor;
    private boolean immersiveFullscreen = true;
    private int safeTopDp = 0;
    private int safeBottomDp = 0;
    private int safeLeftDp = 0;
    private int safeRightDp = 0;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        executor = Executors.newCachedThreadPool();

        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#07070D"));
        w.setNavigationBarColor(Color.parseColor("#07070D"));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = w.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            w.setAttributes(lp);
        }

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#07070D"));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new ComWebViewClient());
        webView.addJavascriptInterface(new AndroidBridge(this), "AndroidBridge");

        webView.setOnApplyWindowInsetsListener((v, insets) -> {
            updateCutoutSafeInsets(insets);
            return insets;
        });

        setContentView(webView);
        applyImmersiveFullscreen();
        webView.loadUrl(START_URL);
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveFullscreen();
        if (webView != null) {
            webView.onResume();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveFullscreen();
        }
    }

    @Override
    protected void onDestroy() {
        if (executor != null) {
            executor.shutdownNow();
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    private void updateCutoutSafeInsets(WindowInsets insets) {
        if (insets == null) return;
        float density = Math.max(1f, getResources().getDisplayMetrics().density);
        int topPx = 0;
        int bottomPx = 0;
        int leftPx = 0;
        int rightPx = 0;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            DisplayCutout cutout = insets.getDisplayCutout();
            if (cutout != null) {
                topPx = cutout.getSafeInsetTop();
                bottomPx = cutout.getSafeInsetBottom();
                leftPx = cutout.getSafeInsetLeft();
                rightPx = cutout.getSafeInsetRight();
            }
        }

        safeTopDp = Math.round(topPx / density);
        safeBottomDp = Math.round(bottomPx / density);
        safeLeftDp = Math.round(leftPx / density);
        safeRightDp = Math.round(rightPx / density);
        pushSafeInsetsToJs();
    }

    private void pushSafeInsetsToJs() {
        if (webView == null) return;
        final String js = "window.__COM_SET_SAFE_INSETS && window.__COM_SET_SAFE_INSETS("
            + safeTopDp + "," + safeBottomDp + "," + safeLeftDp + "," + safeRightDp + ");";
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
        });
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveFullscreen() {
        Window w = getWindow();
        if (w == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            w.setDecorFitsSystemWindows(false);
            WindowInsetsController ctrl = w.getInsetsController();
            if (ctrl != null) {
                if (immersiveFullscreen) {
                    ctrl.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    ctrl.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                } else {
                    ctrl.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                }
            }
        } else {
            View decor = w.getDecorView();
            if (immersiveFullscreen) {
                decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                );
            } else {
                decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript(
                "(function(){ return Boolean(window.__COM_HANDLE_BACK && window.__COM_HANDLE_BACK()); })()",
                value -> {
                    if ("true".equals(value)) {
                        return;
                    }
                    finish();
                }
            );
            return;
        }
        super.onBackPressed();
    }

    private static String guessMimeType(String relPath) {
        String p = relPath.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        return "application/octet-stream";
    }

    private class ComWebViewClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri != null && "https".equalsIgnoreCase(uri.getScheme()) && VIRTUAL_HOST.equalsIgnoreCase(uri.getHost())) {
                String reqPath = uri.getPath();
                if (reqPath == null || reqPath.isEmpty() || "/".equals(reqPath)) {
                    reqPath = "index.html";
                } else if (reqPath.startsWith("/")) {
                    reqPath = reqPath.substring(1);
                }

                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store");
                headers.put("Access-Control-Allow-Origin", "*");

                if (reqPath.contains("..")) {
                    return new WebResourceResponse(
                        "text/plain", "utf-8", 403, "Forbidden", headers,
                        new ByteArrayInputStream(new byte[0])
                    );
                }

                try {
                    InputStream is = getAssets().open(reqPath);
                    String mime = guessMimeType(reqPath);
                    String enc = (mime.startsWith("text/") || mime.equals("application/javascript") || mime.equals("application/json"))
                        ? "utf-8" : null;
                    return new WebResourceResponse(mime, enc, 200, "OK", headers, is);
                } catch (IOException notFound) {
                    return new WebResourceResponse(
                        "text/plain", "utf-8", 404, "Not Found", headers,
                        new ByteArrayInputStream(new byte[0])
                    );
                }
            }
            return super.shouldInterceptRequest(view, request);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri != null && VIRTUAL_HOST.equalsIgnoreCase(uri.getHost())) {
                return false;
            }
            if (uri != null) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {}
                return true;
            }
            return false;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            pushSafeInsetsToJs();
        }
    }

    private static byte[] readAllBytes(InputStream is) throws IOException {
        if (is == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) != -1) {
            out.write(buf, 0, n);
        }
        is.close();
        return out.toByteArray();
    }

    public class AndroidBridge {
        private final Context ctx;

        AndroidBridge(Context ctx) {
            this.ctx = ctx;
        }

        private void dispatchCallback(final String cbId, final String jsonString) {
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                        "window.__COM_NATIVE_CB && window.__COM_NATIVE_CB("
                            + JSONObject.quote(cbId) + "," + JSONObject.quote(jsonString == null ? "" : jsonString) + ");",
                        null
                    );
                }
            });
        }

        @JavascriptInterface
        public void copyText(String text) {
            ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("COM", text == null ? "" : text));
            }
        }

        @JavascriptInterface
        public void saveFileAsync(final String cbId, final String filename, final String content) {
            executor.submit(() -> {
                JSONObject resObj = new JSONObject();
                try {
                    String safeName = (filename == null ? "ilongostan-archive.json" : filename)
                        .replaceAll("[^a-zA-Z0-9._-]", "_");
                    if (safeName.isEmpty()) safeName = "ilongostan-archive.json";
                    File baseDir = ctx.getExternalFilesDir(android.os.Environment.DIRECTORY_DOCUMENTS);
                    if (baseDir == null) baseDir = ctx.getFilesDir();
                    File vaultDir = new File(baseDir, "ILONGOSTAN-Archive-Vault");
                    if (!vaultDir.exists()) vaultDir.mkdirs();
                    File outFile = new File(vaultDir, safeName);
                    byte[] bytes = (content == null ? "" : content).getBytes(StandardCharsets.UTF_8);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                    }
                    resObj.put("ok", true);
                    resObj.put("path", outFile.getAbsolutePath());
                    resObj.put("bytes", bytes.length);
                } catch (Exception ex) {
                    try {
                        resObj.put("ok", false);
                        resObj.put("error", String.valueOf(ex.getMessage()));
                    } catch (Exception ignored) {}
                }
                dispatchCallback(cbId, resObj.toString());
            });
        }

        @JavascriptInterface
        public void haptic(final String kind) {
            runOnUiThread(() -> {
                if (webView != null) {
                    int type = "medium".equals(kind)
                        ? HapticFeedbackConstants.LONG_PRESS
                        : HapticFeedbackConstants.VIRTUAL_KEY;
                    webView.performHapticFeedback(type);
                }
            });
        }

        @JavascriptInterface
        public boolean toggleFullscreen() {
            immersiveFullscreen = !immersiveFullscreen;
            runOnUiThread(MainActivity.this::applyImmersiveFullscreen);
            return immersiveFullscreen;
        }

        @JavascriptInterface
        public boolean isFullscreen() {
            return immersiveFullscreen;
        }

        @JavascriptInterface
        public void httpRequestAsync(
            final String cbId,
            final String urlStr,
            final String method,
            final String headersJson,
            final String body
        ) {
            executor.submit(() -> {
                JSONObject resObj = new JSONObject();
                HttpURLConnection conn = null;
                try {
                    String m = (method == null || method.isEmpty()) ? "GET" : method.toUpperCase();
                    URL url = new URL(urlStr);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod(m);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(22000);
                    conn.setInstanceFollowRedirects(true);
                    conn.setRequestProperty("User-Agent", "ILONGOSTAN-COM-Mobile/2.0");

                    if (headersJson != null && !headersJson.isEmpty()) {
                        JSONObject hdrs = new JSONObject(headersJson);
                        Iterator<String> keys = hdrs.keys();
                        while (keys.hasNext()) {
                            String k = keys.next();
                            conn.setRequestProperty(k, hdrs.optString(k, ""));
                        }
                    }

                    if (body != null && !body.isEmpty() && !"GET".equals(m) && !"HEAD".equals(m)) {
                        byte[] payloadBytes = body.getBytes(StandardCharsets.UTF_8);
                        conn.setDoOutput(true);
                        conn.setFixedLengthStreamingMode(payloadBytes.length);
                        try (OutputStream os = conn.getOutputStream()) {
                            os.write(payloadBytes);
                        }
                    }

                    int code = conn.getResponseCode();
                    InputStream is = code < 400 ? conn.getInputStream() : conn.getErrorStream();
                    String respText = new String(readAllBytes(is), StandardCharsets.UTF_8);

                    resObj.put("ok", code >= 200 && code < 300);
                    resObj.put("status", code);
                    resObj.put("text", respText);
                    String ct = conn.getHeaderField("Content-Type");
                    resObj.put("contentType", ct == null ? "application/json; charset=utf-8" : ct);
                } catch (Exception ex) {
                    try {
                        resObj.put("ok", false);
                        resObj.put("status", 0);
                        resObj.put("networkError", true);
                        resObj.put("error", String.valueOf(ex.getMessage()));
                    } catch (Exception ignored) {}
                } finally {
                    if (conn != null) conn.disconnect();
                }
                dispatchCallback(cbId, resObj.toString());
            });
        }

        @JavascriptInterface
        public void probeUrlsAsync(final String cbId, final String baseUrl) {
            executor.submit(() -> {
                final String cleanBase = (baseUrl == null || baseUrl.isEmpty())
                    ? "https://ilongostan.com"
                    : baseUrl.replaceAll("/+$", "");
                String[] paths = new String[]{"/", "/dodoma", "/mbeya", "/dar", "/portal", "/api/health"};
                List<Callable<JSONObject>> tasks = new ArrayList<>();
                for (final String p : paths) {
                    tasks.add(() -> {
                        JSONObject item = new JSONObject();
                        long t0 = System.nanoTime();
                        HttpURLConnection conn = null;
                        try {
                            item.put("path", p);
                            URL url = new URL(cleanBase + p);
                            conn = (HttpURLConnection) url.openConnection();
                            conn.setRequestMethod("GET");
                            conn.setConnectTimeout(10000);
                            conn.setReadTimeout(10000);
                            conn.setRequestProperty("User-Agent", "ILONGOSTAN-COM-Mobile/2.0");
                            conn.setRequestProperty("Cache-Control", "no-cache");
                            int code = conn.getResponseCode();
                            try {
                                InputStream is = code < 400 ? conn.getInputStream() : conn.getErrorStream();
                                readAllBytes(is);
                            } catch (Exception ignored) {}
                            long ms = Math.max(1L, (System.nanoTime() - t0) / 1_000_000L);
                            item.put("status", code);
                            item.put("ms", ms);
                            String cc = conn.getHeaderField("Cache-Control");
                            String sr = conn.getHeaderField("Speculation-Rules");
                            item.put("cacheControl", cc == null ? "" : cc);
                            item.put("speculationRules", sr == null ? "" : sr);
                        } catch (Exception ex) {
                            long ms = Math.max(1L, (System.nanoTime() - t0) / 1_000_000L);
                            try {
                                item.put("status", 0);
                                item.put("ms", ms);
                                item.put("error", String.valueOf(ex.getMessage()));
                            } catch (Exception ignored) {}
                        } finally {
                            if (conn != null) conn.disconnect();
                        }
                        return item;
                    });
                }

                JSONArray arr = new JSONArray();
                try {
                    List<Future<JSONObject>> futures = executor.invokeAll(tasks);
                    for (Future<JSONObject> f : futures) {
                        arr.put(f.get());
                    }
                } catch (Exception ignored) {}
                dispatchCallback(cbId, arr.toString());
            });
        }
    }
}
