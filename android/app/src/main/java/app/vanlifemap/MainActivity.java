package app.vanlifemap;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Message;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.window.OnBackInvokedDispatcher;

import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;

import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

import org.json.JSONObject;

import java.util.concurrent.Executors;

/**
 * Vanlife Map: the website shown in the app's own web engine (Android System WebView), so it needs no browser and
 * never shows an address bar. Links to other sites and apps (Google Maps, websites) open outside the app.
 * Google sign-in uses Android's account picker (Google blocks its web sign-in page inside apps); the ID token goes
 * to the page, which signs in with it exactly as with the web button (same web client ID, so the same accounts).
 */
public class MainActivity extends Activity {
    static final String HOME = "https://vanlife-map.annajagiello.workers.dev/";
    static final String HOST = "vanlife-map.annajagiello.workers.dev";
    // The web client ID (account.js CLIENT_ID): tokens are issued for it, so the server accepts them unchanged.
    static final String WEB_CLIENT_ID = "988770051891-dr9ava1do6jdn13j4tfeodltpj46dst0.apps.googleusercontent.com";
    static final int REQ_LOCATION = 1;

    WebView web;
    View topBar, bottomBar;
    String geoOrigin;
    GeolocationPermissions.Callback geoCallback;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        topBar = new View(this); topBar.setBackgroundColor(Color.parseColor("#0f766e"));
        bottomBar = new View(this); bottomBar.setBackgroundColor(Color.parseColor("#fafaf7"));
        web = new WebView(this);
        root.addView(topBar, new LinearLayout.LayoutParams(-1, 0));
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1f));
        root.addView(bottomBar, new LinearLayout.LayoutParams(-1, 0));
        setContentView(root);

        // Android 15+ draws apps under the status and navigation bars: keep the page between them.
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets b = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                topBar.getLayoutParams().height = b.top;
                bottomBar.getLayoutParams().height = b.bottom;
                root.setPadding(b.left, 0, b.right, 0);
                topBar.requestLayout(); bottomBar.requestLayout();
                return WindowInsets.CONSUMED;
            });
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) c.setSystemBarsAppearance(WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS | WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS);
        }

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setSupportMultipleWindows(true); // target="_blank" links arrive in onCreateWindow and open outside
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUserAgentString(s.getUserAgentString() + " VanlifeMapAndroid/" + BuildConfigVersion.NAME);
        web.addJavascriptInterface(new Bridge(), "VanlifeAndroid");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return openOutside(req.getUrl());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (hasLocationPermission()) { callback.invoke(origin, true, false); return; }
                geoOrigin = origin; geoCallback = callback;
                requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION);
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message resultMsg) {
                // A new window (link with target="_blank" or window.open): catch its address and open it outside.
                WebView temp = new WebView(MainActivity.this);
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        Uri u = req.getUrl();
                        if (!openOutside(u)) web.loadUrl(u.toString());
                        v.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) resultMsg.obj).setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }
        });

        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        Uri start = getIntent() != null ? getIntent().getData() : null;
        if (saved != null) web.restoreState(saved);
        else web.loadUrl(start != null && HOST.equals(start.getHost()) ? start.toString() : HOME);
    }

    /** Our own site stays in the app; everything else (Google Maps, other websites, geo:, mailto:) opens outside. */
    boolean openOutside(Uri u) {
        String scheme = u.getScheme() == null ? "" : u.getScheme();
        if (("https".equals(scheme) || "http".equals(scheme)) && HOST.equals(u.getHost())) return false;
        try {
            Intent i = "intent".equals(scheme) ? Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME) : new Intent(Intent.ACTION_VIEW, u);
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(i);
        } catch (ActivityNotFoundException | java.net.URISyntaxException e) {
            // no app can open it: ignore
        }
        return true;
    }

    /** Back: first let the page close what is open (spot card, settings), then go back in the page, then leave. */
    void handleBack() {
        web.evaluateJavascript("(window.vanlifeBack && window.vanlifeBack()) ? 1 : 0", (r) -> {
            if ("1".equals(r)) return;
            if (web.canGoBack()) web.goBack();
            else finish();
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() { handleBack(); } // Android 12 and older

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Uri u = intent.getData();
        if (u != null && HOST.equals(u.getHost())) web.loadUrl(u.toString());
    }

    boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code == REQ_LOCATION && geoCallback != null) {
            geoCallback.invoke(geoOrigin, hasLocationPermission(), false);
            geoCallback = null;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

    @Override
    protected void onResume() { super.onResume(); web.onResume(); }

    @Override
    protected void onPause() { web.onPause(); super.onPause(); }

    /** Called from the page: window.VanlifeAndroid.signIn(). The result comes back as window.onNativeGoogleSignIn(token, error). */
    class Bridge {
        @JavascriptInterface
        public void signIn() { runOnUiThread(MainActivity.this::googleSignIn); }

        @JavascriptInterface
        public String version() { return BuildConfigVersion.NAME; }
    }

    void googleSignIn() {
        GetSignInWithGoogleOption option = new GetSignInWithGoogleOption.Builder(WEB_CLIENT_ID).build();
        GetCredentialRequest request = new GetCredentialRequest.Builder().addCredentialOption(option).build();
        CredentialManager.create(this).getCredentialAsync(this, request, new CancellationSignal(), Executors.newSingleThreadExecutor(),
                new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                    @Override
                    public void onResult(GetCredentialResponse response) {
                        Credential c = response.getCredential();
                        if (c instanceof CustomCredential && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(c.getType())) {
                            try {
                                deliver(GoogleIdTokenCredential.createFrom(c.getData()).getIdToken(), null);
                            } catch (Exception e) { deliver(null, "Google returned an unreadable answer"); }
                        } else deliver(null, "Google returned an unexpected answer");
                    }

                    @Override
                    public void onError(GetCredentialException e) {
                        // Google also reports setup problems (e.g. "[16] Account reauth failed" for an
                        // unregistered signing key) as cancellations, so only a real user cancel stays silent.
                        String msg = String.valueOf(e.getMessage());
                        boolean userCancel = e instanceof GetCredentialCancellationException
                                && !msg.matches(".*\\[\\d+\\].*");
                        deliver(null, userCancel ? "cancelled" : msg);
                    }
                });
    }

    void deliver(String token, String error) {
        String js = "window.onNativeGoogleSignIn && window.onNativeGoogleSignIn(" + JSONObject.quote(token == null ? "" : token) + ", " + JSONObject.quote(error == null ? "" : error) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }
}
