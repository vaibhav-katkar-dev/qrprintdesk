package in.qrprintdesk.customer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.text.Editable;
import android.text.TextWatcher;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * QrPrintDesk Customer Android App (Ultra-lightweight WebView + Native Share & Store Picker):
 * - No login needed, direct use for customers.
 * - Accepts incoming PDFs & images via Android Share Sheet (WhatsApp, Files, Gallery).
 * - Identifies stores by scanning Store QR or entering Shop Username, remembers shop name & customer name.
 * - Reuses exact customer web HTML (/shop/<slug>) via AndroidPrintBridge.
 */
public class MainActivity extends Activity {
    private static final int REQ_SCAN_QR = 101;
    private static final int REQ_FILE_CHOOSER = 102;

    private StoreRepository repo;
    private final List<ShareHelper.PendingDoc> pendingDocs = Collections.synchronizedList(new ArrayList<>());
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private LinearLayout rootLayout;
    private ScrollView pickerScreen;
    private LinearLayout webScreen;
    private WebView webView;
    private TextView shareBannerView;
    private TextView webHeaderStoreTitle;
    private LinearLayout savedStoresContainer;
    private EditText slugInput;
    private EditText nameInput;
    private EditText serverUrlInput;
    private LinearLayout serverUrlBox;

    private String currentSlug = "";
    private ValueCallback<Uri[]> filePathCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        repo = new StoreRepository(this, getString(R.string.default_server_url));
        buildUi();
        handleIncomingIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            executor.execute(() -> {
                List<ShareHelper.PendingDoc> docs = ShareHelper.extractFromIntent(this, intent);
                if (!docs.isEmpty()) {
                    pendingDocs.addAll(docs);
                    mainHandler.post(() -> {
                        if (webScreen.getVisibility() == View.VISIBLE && !currentSlug.isEmpty()) {
                            // Already inside a store WebView — push incoming files straight in!
                            pushPendingFilesIntoWebView();
                            Toast.makeText(this, "Added " + docs.size() + " shared file(s)", Toast.LENGTH_SHORT).show();
                        } else {
                            // Show Store Chooser with clear incoming banner
                            showStorePicker();
                        }
                    });
                }
            });
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            parseAndOpenInput(intent.getData().toString());
        } else {
            showStorePicker();
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable cardBg(String fillHex, String strokeHex, int radiusDp) {
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(Color.parseColor(fillHex));
        if (strokeHex != null) gd.setStroke(dp(1), Color.parseColor(strokeHex));
        gd.setCornerRadius(dp(radiusDp));
        return gd;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void buildUi() {
        rootLayout = new LinearLayout(this);
        rootLayout.setOrientation(LinearLayout.VERTICAL);
        rootLayout.setBackgroundColor(Color.parseColor("#F8FAFC"));

        // ── SCREEN 1: NATIVE STORE PICKER + QR + USERNAME + BASIC NAME ──
        pickerScreen = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(16), dp(20), dp(16), dp(28));

        // Brand Header
        LinearLayout headerRow = new LinearLayout(this);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        headerRow.setPadding(0, 0, 0, dp(16));

        TextView logoBadge = new TextView(this);
        logoBadge.setText("QR");
        logoBadge.setTextColor(Color.WHITE);
        logoBadge.setTextSize(14f);
        logoBadge.setTypeface(null, Typeface.BOLD);
        logoBadge.setGravity(Gravity.CENTER);
        logoBadge.setBackground(cardBg("#0F172A", null, 10));
        LinearLayout.LayoutParams logoLp = new LinearLayout.LayoutParams(dp(40), dp(40));
        logoLp.rightMargin = dp(12);
        headerRow.addView(logoBadge, logoLp);

        LinearLayout titleWrap = new LinearLayout(this);
        titleWrap.setOrientation(LinearLayout.VERTICAL);
        TextView appTitle = new TextView(this);
        appTitle.setText("QrPrintDesk");
        appTitle.setTextColor(Color.parseColor("#0F172A"));
        appTitle.setTextSize(19f);
        appTitle.setTypeface(null, Typeface.BOLD);
        titleWrap.addView(appTitle);

        TextView appSub = new TextView(this);
        appSub.setText("Instant Share & Print • No Login Needed");
        appSub.setTextColor(Color.parseColor("#64748B"));
        appSub.setTextSize(12f);
        titleWrap.addView(appSub);
        headerRow.addView(titleWrap);
        body.addView(headerRow);

        // Incoming Share Banner (visible when user shared from WhatsApp / Files)
        shareBannerView = new TextView(this);
        shareBannerView.setBackground(cardBg("#EFF6FF", "#93C5FD", 12));
        shareBannerView.setTextColor(Color.parseColor("#1E40AF"));
        shareBannerView.setTextSize(13f);
        shareBannerView.setTypeface(null, Typeface.BOLD);
        shareBannerView.setPadding(dp(14), dp(12), dp(14), dp(12));
        shareBannerView.setVisibility(View.GONE);
        LinearLayout.LayoutParams sbLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sbLp.bottomMargin = dp(14);
        body.addView(shareBannerView, sbLp);

        // Card 1: Scan QR or Enter Store Username
        LinearLayout findCard = new LinearLayout(this);
        findCard.setOrientation(LinearLayout.VERTICAL);
        findCard.setBackground(cardBg("#FFFFFF", "#E2E8F0", 14));
        findCard.setPadding(dp(16), dp(16), dp(16), dp(16));
        LinearLayout.LayoutParams fcLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fcLp.bottomMargin = dp(14);

        TextView findHeading = new TextView(this);
        findHeading.setText("Choose or Add Print Store");
        findHeading.setTextColor(Color.parseColor("#0F172A"));
        findHeading.setTextSize(15f);
        findHeading.setTypeface(null, Typeface.BOLD);
        findHeading.setPadding(0, 0, 0, dp(10));
        findCard.addView(findHeading);

        Button scanBtn = new Button(this);
        scanBtn.setText("Scan Store QR Code");
        scanBtn.setTextColor(Color.WHITE);
        scanBtn.setTextSize(14f);
        scanBtn.setTypeface(null, Typeface.BOLD);
        scanBtn.setAllCaps(false);
        scanBtn.setBackground(cardBg("#2563EB", null, 10));
        scanBtn.setPadding(dp(14), dp(12), dp(14), dp(12));
        scanBtn.setOnClickListener(v -> startActivityForResult(new Intent(this, QrScanActivity.class), REQ_SCAN_QR));
        LinearLayout.LayoutParams scanLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        scanLp.bottomMargin = dp(12);
        findCard.addView(scanBtn, scanLp);

        TextView orLbl = new TextView(this);
        orLbl.setText("Or enter store username / paste link:");
        orLbl.setTextColor(Color.parseColor("#475569"));
        orLbl.setTextSize(12f);
        orLbl.setPadding(0, 0, 0, dp(6));
        findCard.addView(orLbl);

        LinearLayout usernameRow = new LinearLayout(this);
        usernameRow.setOrientation(LinearLayout.HORIZONTAL);
        slugInput = new EditText(this);
        slugInput.setHint("e.g. sharma-print");
        slugInput.setSingleLine(true);
        slugInput.setTextSize(14f);
        slugInput.setTextColor(Color.parseColor("#0F172A"));
        slugInput.setBackground(cardBg("#F8FAFC", "#CBD5E1", 9));
        slugInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams siLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        siLp.rightMargin = dp(8);
        usernameRow.addView(slugInput, siLp);

        Button goBtn = new Button(this);
        goBtn.setText("Open");
        goBtn.setTextColor(Color.WHITE);
        goBtn.setAllCaps(false);
        goBtn.setTypeface(null, Typeface.BOLD);
        goBtn.setBackground(cardBg("#0F172A", null, 9));
        goBtn.setPadding(dp(16), dp(10), dp(16), dp(10));
        goBtn.setOnClickListener(v -> parseAndOpenInput(slugInput.getText().toString()));
        usernameRow.addView(goBtn);
        findCard.addView(usernameRow);

        body.addView(findCard, fcLp);

        // Card 2: Saved Stores List (with shop name & 1-tap open)
        LinearLayout savedCard = new LinearLayout(this);
        savedCard.setOrientation(LinearLayout.VERTICAL);
        savedCard.setBackground(cardBg("#FFFFFF", "#E2E8F0", 14));
        savedCard.setPadding(dp(16), dp(16), dp(16), dp(16));
        LinearLayout.LayoutParams scLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        scLp.bottomMargin = dp(14);

        TextView savedHeading = new TextView(this);
        savedHeading.setText("Saved Print Stores");
        savedHeading.setTextColor(Color.parseColor("#0F172A"));
        savedHeading.setTextSize(15f);
        savedHeading.setTypeface(null, Typeface.BOLD);
        savedHeading.setPadding(0, 0, 0, dp(8));
        savedCard.addView(savedHeading);

        savedStoresContainer = new LinearLayout(this);
        savedStoresContainer.setOrientation(LinearLayout.VERTICAL);
        savedCard.addView(savedStoresContainer);
        body.addView(savedCard, scLp);

        // Card 3: Customer Basic Info for Reuse (Name) + Optional Custom Server Link
        LinearLayout profileCard = new LinearLayout(this);
        profileCard.setOrientation(LinearLayout.VERTICAL);
        profileCard.setBackground(cardBg("#FFFFFF", "#E2E8F0", 14));
        profileCard.setPadding(dp(16), dp(14), dp(16), dp(14));

        TextView nameHeading = new TextView(this);
        nameHeading.setText("Your Name (Saved for Faster Pickup)");
        nameHeading.setTextColor(Color.parseColor("#0F172A"));
        nameHeading.setTextSize(13f);
        nameHeading.setTypeface(null, Typeface.BOLD);
        nameHeading.setPadding(0, 0, 0, dp(6));
        profileCard.addView(nameHeading);

        nameInput = new EditText(this);
        nameInput.setHint("Your pickup name (optional)");
        nameInput.setSingleLine(true);
        nameInput.setTextSize(14f);
        nameInput.setText(repo.getCustomerName());
        nameInput.setBackground(cardBg("#F8FAFC", "#CBD5E1", 9));
        nameInput.setPadding(dp(12), dp(9), dp(12), dp(9));
        nameInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                repo.setCustomerName(s == null ? "" : s.toString());
            }
        });
        profileCard.addView(nameInput);

        TextView toggleServerBtn = new TextView(this);
        toggleServerBtn.setText("Server Settings");
        toggleServerBtn.setTextColor(Color.parseColor("#64748B"));
        toggleServerBtn.setTextSize(11.5f);
        toggleServerBtn.setPadding(0, dp(10), 0, 0);
        profileCard.addView(toggleServerBtn);

        serverUrlBox = new LinearLayout(this);
        serverUrlBox.setOrientation(LinearLayout.HORIZONTAL);
        serverUrlBox.setVisibility(View.GONE);
        serverUrlBox.setPadding(0, dp(8), 0, 0);

        serverUrlInput = new EditText(this);
        serverUrlInput.setText(repo.getServerUrl());
        serverUrlInput.setSingleLine(true);
        serverUrlInput.setTextSize(12.5f);
        serverUrlInput.setBackground(cardBg("#F8FAFC", "#CBD5E1", 8));
        serverUrlInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        LinearLayout.LayoutParams suLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        suLp.rightMargin = dp(8);
        serverUrlBox.addView(serverUrlInput, suLp);

        Button saveServerBtn = new Button(this);
        saveServerBtn.setText("Save");
        saveServerBtn.setAllCaps(false);
        saveServerBtn.setTextColor(Color.WHITE);
        saveServerBtn.setBackground(cardBg("#334155", null, 8));
        saveServerBtn.setOnClickListener(v -> {
            repo.setServerUrl(serverUrlInput.getText().toString());
            Toast.makeText(this, "Server URL updated", Toast.LENGTH_SHORT).show();
            serverUrlBox.setVisibility(View.GONE);
        });
        serverUrlBox.addView(saveServerBtn);
        profileCard.addView(serverUrlBox);

        toggleServerBtn.setOnClickListener(v ->
            serverUrlBox.setVisibility(serverUrlBox.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE));

        body.addView(profileCard);
        pickerScreen.addView(body);
        rootLayout.addView(pickerScreen, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // ── SCREEN 2: CUSTOMER UPLOAD HTML IN WEBVIEW ──
        webScreen = new LinearLayout(this);
        webScreen.setOrientation(LinearLayout.VERTICAL);
        webScreen.setVisibility(View.GONE);

        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(Color.parseColor("#0F172A"));
        topBar.setPadding(dp(10), dp(8), dp(10), dp(8));

        Button backBtn = new Button(this);
        backBtn.setText("Stores");
        backBtn.setTextColor(Color.WHITE);
        backBtn.setTextSize(12.5f);
        backBtn.setAllCaps(false);
        backBtn.setBackground(cardBg("#1E293B", "#334155", 8));
        backBtn.setPadding(dp(12), dp(6), dp(12), dp(6));
        backBtn.setOnClickListener(v -> showStorePicker());
        topBar.addView(backBtn);

        webHeaderStoreTitle = new TextView(this);
        webHeaderStoreTitle.setTextColor(Color.WHITE);
        webHeaderStoreTitle.setTextSize(14f);
        webHeaderStoreTitle.setTypeface(null, Typeface.BOLD);
        webHeaderStoreTitle.setPadding(dp(12), 0, dp(12), 0);
        webHeaderStoreTitle.setSingleLine(true);
        topBar.addView(webHeaderStoreTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button qrQuickBtn = new Button(this);
        qrQuickBtn.setText("Scan QR");
        qrQuickBtn.setTextColor(Color.WHITE);
        qrQuickBtn.setTextSize(12f);
        qrQuickBtn.setAllCaps(false);
        qrQuickBtn.setBackground(cardBg("#2563EB", null, 8));
        qrQuickBtn.setPadding(dp(10), dp(6), dp(10), dp(6));
        qrQuickBtn.setOnClickListener(v -> startActivityForResult(new Intent(this, QrScanActivity.class), REQ_SCAN_QR));
        topBar.addView(qrQuickBtn);

        webScreen.addView(topBar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        webView.addJavascriptInterface(new AndroidPrintBridge(), "AndroidPrintBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u != null && u.getPath() != null && !u.toString().startsWith(repo.getServerUrl())) {
                    // Keep Cashfree / external payment gateways inside browser cleanly if needed
                    String host = u.getHost() == null ? "" : u.getHost();
                    if (host.contains("cashfree") || host.contains("payu")) return false;
                }
                return false;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView wv, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/pdf", "image/*"});
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(Intent.createChooser(intent, "Select Documents or Photos"), REQ_FILE_CHOOSER);
                return true;
            }
        });

        webScreen.addView(webView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        rootLayout.addView(webScreen, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(rootLayout);
    }

    private void showStorePicker() {
        webScreen.setVisibility(View.GONE);
        pickerScreen.setVisibility(View.VISIBLE);
        nameInput.setText(repo.getCustomerName());

        int count = pendingDocs.size();
        if (count > 0) {
            shareBannerView.setVisibility(View.VISIBLE);
            String first = pendingDocs.get(0).name;
            shareBannerView.setText(count == 1
                ? "Ready to print \"" + first + "\" — pick a store below:"
                : count + " shared documents ready — pick a store below:");
        } else {
            shareBannerView.setVisibility(View.GONE);
        }

        renderSavedStores();
    }

    private void renderSavedStores() {
        savedStoresContainer.removeAllViews();
        List<StoreRepository.SavedStore> list = repo.getSavedStores();
        if (list.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("No saved stores yet. Scan a shop's QR code or enter its username above.");
            empty.setTextColor(Color.parseColor("#64748B"));
            empty.setTextSize(12.5f);
            empty.setPadding(0, dp(4), 0, dp(4));
            savedStoresContainer.addView(empty);
            return;
        }

        for (StoreRepository.SavedStore st : list) {
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setBackground(cardBg("#F8FAFC", "#E2E8F0", 10));
            row.setPadding(dp(12), dp(10), dp(10), dp(10));
            LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            rLp.bottomMargin = dp(8);

            LinearLayout infoCol = new LinearLayout(this);
            infoCol.setOrientation(LinearLayout.VERTICAL);
            TextView nm = new TextView(this);
            nm.setText(st.name);
            nm.setTextColor(Color.parseColor("#0F172A"));
            nm.setTextSize(14f);
            nm.setTypeface(null, Typeface.BOLD);
            infoCol.addView(nm);

            TextView sg = new TextView(this);
            sg.setText("@" + st.slug);
            sg.setTextColor(Color.parseColor("#2563EB"));
            sg.setTextSize(11.5f);
            infoCol.addView(sg);
            row.addView(infoCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            Button openBtn = new Button(this);
            openBtn.setText(pendingDocs.isEmpty() ? "Open" : "Send Here");
            openBtn.setTextColor(Color.WHITE);
            openBtn.setTextSize(12f);
            openBtn.setTypeface(null, Typeface.BOLD);
            openBtn.setAllCaps(false);
            openBtn.setBackground(cardBg("#2563EB", null, 8));
            openBtn.setPadding(dp(12), dp(6), dp(12), dp(6));
            openBtn.setOnClickListener(v -> openStoreInWebView(st.slug, st.name, st.serverUrl));
            LinearLayout.LayoutParams obLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            obLp.rightMargin = dp(6);
            row.addView(openBtn, obLp);

            Button delBtn = new Button(this);
            delBtn.setText("×");
            delBtn.setTextColor(Color.parseColor("#64748B"));
            delBtn.setTextSize(15f);
            delBtn.setBackgroundColor(Color.TRANSPARENT);
            delBtn.setMinWidth(dp(32));
            delBtn.setMinimumWidth(dp(32));
            delBtn.setOnClickListener(v -> {
                repo.removeStore(st.slug);
                renderSavedStores();
            });
            row.addView(delBtn);

            savedStoresContainer.addView(row, rLp);
        }
    }

    private void parseAndOpenInput(String rawInput) {
        String raw = rawInput == null ? "" : rawInput.trim();
        if (raw.isEmpty()) {
            Toast.makeText(this, "Enter store username or scan QR", Toast.LENGTH_SHORT).show();
            return;
        }
        String targetServer = repo.getServerUrl();
        String slug = raw;
        if (raw.startsWith("http://") || raw.startsWith("https://")) {
            try {
                Uri u = Uri.parse(raw);
                String schemeHost = u.getScheme() + "://" + u.getAuthority();
                if (!schemeHost.isEmpty()) targetServer = schemeHost;
                String p = u.getPath() == null ? "" : u.getPath();
                int shopIdx = p.indexOf("/shop/");
                if (shopIdx >= 0) {
                    slug = p.substring(shopIdx + 6);
                } else {
                    slug = u.getLastPathSegment();
                }
            } catch (Exception ignored) {}
        }
        if (slug != null) {
            slug = slug.replaceAll("^[@/]+|[/]+$", "").trim().toLowerCase();
        }
        if (slug == null || slug.isEmpty()) {
            Toast.makeText(this, "Invalid store code or URL", Toast.LENGTH_SHORT).show();
            return;
        }

        final String finalSlug = slug;
        final String finalServer = StoreRepository.trimTrailingSlash(targetServer);
        Toast.makeText(this, "Connecting to @" + finalSlug + "...", Toast.LENGTH_SHORT).show();

        executor.execute(() -> {
            String fetchedName = finalSlug;
            boolean verified = false;
            try {
                URL url = new URL(finalServer + "/api/shops/" + URLEncoder.encode(finalSlug, "UTF-8") + "/info");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                if (conn.getResponseCode() == 200) {
                    BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                    JSONObject obj = new JSONObject(sb.toString());
                    fetchedName = obj.optString("name", finalSlug);
                    verified = true;
                }
                conn.disconnect();
            } catch (Exception ignored) {}

            final String displayName = fetchedName;
            final boolean isOk = verified;
            mainHandler.post(() -> {
                if (!isOk) {
                    Toast.makeText(this, "Opening @" + finalSlug + " (offline preview)", Toast.LENGTH_SHORT).show();
                }
                repo.setServerUrl(finalServer);
                repo.saveStore(finalSlug, displayName, finalServer);
                slugInput.setText("");
                openStoreInWebView(finalSlug, displayName, finalServer);
            });
        });
    }

    private void openStoreInWebView(String slug, String shopName, String serverUrl) {
        currentSlug = slug;
        String base = StoreRepository.trimTrailingSlash(
            (serverUrl == null || serverUrl.isEmpty()) ? repo.getServerUrl() : serverUrl
        );
        repo.saveStore(slug, shopName, base);
        webHeaderStoreTitle.setText(shopName + " (@" + slug + ")");
        pickerScreen.setVisibility(View.GONE);
        webScreen.setVisibility(View.VISIBLE);
        webView.loadUrl(base + "/shop/" + Uri.encode(slug));
    }

    private void pushPendingFilesIntoWebView() {
        webView.evaluateJavascript(
            "(async function(){ if (window.__qrdApp && window.AndroidPrintBridge) { " +
            "var batch=[]; var j; while((j = window.AndroidPrintBridge.popNextPendingFileJson())){ " +
            "try{ batch.push(JSON.parse(j)); }catch(e){} } " +
            "if(batch.length && window.__androidReceiveSharedFiles){ await window.__androidReceiveSharedFiles(batch); } " +
            "} })();",
            null
        );
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SCAN_QR && resultCode == RESULT_OK && data != null) {
            String qr = data.getStringExtra(QrScanActivity.EXTRA_QR_VALUE);
            if (qr != null && !qr.trim().isEmpty()) {
                parseAndOpenInput(qr);
            }
        } else if (requestCode == REQ_FILE_CHOOSER) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (webScreen.getVisibility() == View.VISIBLE) {
            if (webView.canGoBack()) {
                webView.goBack();
            } else {
                showStorePicker();
            }
        } else {
            super.onBackPressed();
        }
    }

    /**
     * JS Bridge exposed as window.AndroidPrintBridge inside the reused customer HTML page.
     */
    public class AndroidPrintBridge {
        @JavascriptInterface
        public String popNextPendingFileJson() {
            synchronized (pendingDocs) {
                if (pendingDocs.isEmpty()) return "";
                return pendingDocs.remove(0).toJson();
            }
        }

        @JavascriptInterface
        public String getCustomerName() {
            return repo.getCustomerName();
        }

        @JavascriptInterface
        public void setCustomerName(String name) {
            repo.setCustomerName(name);
            mainHandler.post(() -> {
                if (nameInput != null && !String.valueOf(nameInput.getText()).equals(name)) {
                    nameInput.setText(name == null ? "" : name);
                }
            });
        }

        @JavascriptInterface
        public void switchStore() {
            mainHandler.post(MainActivity.this::showStorePicker);
        }

        @JavascriptInterface
        public void savePdfReceipt(String filename, String base64Pdf) {
            executor.execute(() -> {
                try {
                    String safeName = (filename == null || filename.trim().isEmpty())
                        ? "Receipt_" + System.currentTimeMillis() + ".pdf"
                        : filename.replaceAll("[^a-zA-Z0-9._-]", "_");
                    if (!safeName.toLowerCase().endsWith(".pdf")) safeName += ".pdf";
                    byte[] bytes = Base64.decode(base64Pdf, Base64.DEFAULT);
                    Uri savedUri = null;

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        ContentValues cv = new ContentValues();
                        cv.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                        cv.put(MediaStore.Downloads.MIME_TYPE, "application/pdf");
                        cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/QrPrintDesk");
                        ContentResolver cr = getContentResolver();
                        savedUri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                        if (savedUri != null) {
                            try (OutputStream os = cr.openOutputStream(savedUri)) {
                                if (os != null) os.write(bytes);
                            }
                        }
                    } else {
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (dir == null) dir = getCacheDir();
                        if (!dir.exists()) dir.mkdirs();
                        File out = new File(dir, safeName);
                        try (FileOutputStream fos = new FileOutputStream(out)) {
                            fos.write(bytes);
                        }
                        savedUri = Uri.fromFile(out);
                    }

                    final Uri viewUri = savedUri;
                    final String finalName = safeName;
                    mainHandler.post(() -> {
                        Toast.makeText(MainActivity.this, "Saved PDF to Downloads: " + finalName, Toast.LENGTH_LONG).show();
                        if (viewUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            try {
                                Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                                viewIntent.setDataAndType(viewUri, "application/pdf");
                                viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NO_HISTORY);
                                startActivity(Intent.createChooser(viewIntent, "Open Receipt PDF"));
                            } catch (Exception ignored) {}
                        }
                    });
                } catch (Exception e) {
                    mainHandler.post(() ->
                        Toast.makeText(MainActivity.this, "Receipt download failed: " + e.getMessage(), Toast.LENGTH_SHORT).show()
                    );
                }
            });
        }
    }
}
