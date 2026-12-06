package in.qrprintdesk.customer;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/**
 * Lightweight SharedPreferences storage for saved stores, last active store,
 * server URL preference, and customer pickup name (reused without login).
 */
public class StoreRepository {
    private static final String PREFS = "qrd_customer_prefs";
    private static final String KEY_STORES = "saved_stores_json";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_CUSTOMER_NAME = "customer_name";
    private static final String KEY_LAST_SLUG = "last_slug";

    public static class SavedStore {
        public final String slug;
        public final String name;
        public final String serverUrl;
        public final long lastUsedAt;

        public SavedStore(String slug, String name, String serverUrl, long lastUsedAt) {
            this.slug = slug;
            this.name = name;
            this.serverUrl = serverUrl;
            this.lastUsedAt = lastUsedAt;
        }
    }

    private final SharedPreferences prefs;
    private final String defaultServerUrl;

    public StoreRepository(Context ctx, String defaultServerUrl) {
        this.prefs = ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        this.defaultServerUrl = trimTrailingSlash(defaultServerUrl);
    }

    public String getServerUrl() {
        String s = prefs.getString(KEY_SERVER_URL, defaultServerUrl);
        return (s == null || s.trim().isEmpty()) ? defaultServerUrl : trimTrailingSlash(s.trim());
    }

    public void setServerUrl(String url) {
        String clean = trimTrailingSlash(url == null ? "" : url.trim());
        if (clean.isEmpty()) clean = defaultServerUrl;
        prefs.edit().putString(KEY_SERVER_URL, clean).apply();
    }

    public String getCustomerName() {
        return prefs.getString(KEY_CUSTOMER_NAME, "");
    }

    public void setCustomerName(String name) {
        prefs.edit().putString(KEY_CUSTOMER_NAME, name == null ? "" : name.trim()).apply();
    }

    public String getLastSlug() {
        return prefs.getString(KEY_LAST_SLUG, "");
    }

    public List<SavedStore> getSavedStores() {
        List<SavedStore> out = new ArrayList<>();
        try {
            String raw = prefs.getString(KEY_STORES, "[]");
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                String slug = o.optString("slug", "").trim();
                if (!slug.isEmpty()) {
                    out.add(new SavedStore(
                        slug,
                        o.optString("name", slug),
                        o.optString("serverUrl", getServerUrl()),
                        o.optLong("lastUsedAt", 0L)
                    ));
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    public void saveStore(String slug, String shopName, String serverUrl) {
        if (slug == null || slug.trim().isEmpty()) return;
        String cleanSlug = slug.trim().toLowerCase();
        String cleanName = (shopName == null || shopName.trim().isEmpty()) ? cleanSlug : shopName.trim();
        String cleanServer = (serverUrl == null || serverUrl.trim().isEmpty()) ? getServerUrl() : trimTrailingSlash(serverUrl.trim());

        List<SavedStore> existing = getSavedStores();
        List<SavedStore> updated = new ArrayList<>();
        updated.add(new SavedStore(cleanSlug, cleanName, cleanServer, System.currentTimeMillis()));
        for (SavedStore st : existing) {
            if (!st.slug.equalsIgnoreCase(cleanSlug)) {
                updated.add(st);
            }
        }
        persistStores(updated);
        prefs.edit().putString(KEY_LAST_SLUG, cleanSlug).apply();
    }

    public void removeStore(String slug) {
        if (slug == null) return;
        List<SavedStore> existing = getSavedStores();
        List<SavedStore> updated = new ArrayList<>();
        for (SavedStore st : existing) {
            if (!st.slug.equalsIgnoreCase(slug)) updated.add(st);
        }
        persistStores(updated);
    }

    private void persistStores(List<SavedStore> stores) {
        try {
            JSONArray arr = new JSONArray();
            int cap = Math.min(stores.size(), 25);
            for (int i = 0; i < cap; i++) {
                SavedStore s = stores.get(i);
                JSONObject o = new JSONObject();
                o.put("slug", s.slug);
                o.put("name", s.name);
                o.put("serverUrl", s.serverUrl);
                o.put("lastUsedAt", s.lastUsedAt);
                arr.put(o);
            }
            prefs.edit().putString(KEY_STORES, arr.toString()).apply();
        } catch (Exception ignored) {}
    }

    public static String trimTrailingSlash(String u) {
        String s = u == null ? "" : u.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }
}
