package in.qrprintdesk.customer;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Safely extracts incoming documents shared from WhatsApp, Files, Gallery, or other apps
 * into an in-memory queue that the WebView customer upload UI consumes one item at a time.
 */
public class ShareHelper {
    public static class PendingDoc {
        public final String name;
        public final String mimeType;
        public final long size;
        public final String base64;

        public PendingDoc(String name, String mimeType, long size, String base64) {
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
            this.base64 = base64;
        }

        public String toJson() {
            try {
                JSONObject o = new JSONObject();
                o.put("name", name);
                o.put("mimeType", mimeType);
                o.put("size", size);
                o.put("base64", base64);
                return o.toString();
            } catch (Exception e) {
                return "";
            }
        }
    }

    private static final int MAX_FILE_BYTES = 25 * 1024 * 1024;

    public static List<PendingDoc> extractFromIntent(Context ctx, Intent intent) {
        List<PendingDoc> result = new ArrayList<>();
        if (intent == null) return result;

        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }

        ContentResolver cr = ctx.getContentResolver();
        for (int i = 0; i < uris.size(); i++) {
            Uri uri = uris.get(i);
            if (uri == null) continue;
            try {
                String mime = cr.getType(uri);
                String name = queryDisplayName(cr, uri);
                if (mime == null || mime.trim().isEmpty() || "application/octet-stream".equals(mime)) {
                    String ext = name != null && name.contains(".")
                        ? name.substring(name.lastIndexOf('.') + 1).toLowerCase()
                        : MimeTypeMap.getFileExtensionFromUrl(uri.toString());
                    if ("pdf".equalsIgnoreCase(ext)) mime = "application/pdf";
                    else if (ext != null && !ext.isEmpty()) {
                        String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.toLowerCase());
                        if (guessed != null) mime = guessed;
                    }
                }
                if (mime == null || mime.trim().isEmpty()) mime = "application/pdf";
                if (name == null || name.trim().isEmpty()) {
                    String ext = mime.contains("pdf") ? ".pdf" : ".jpg";
                    name = "shared_doc_" + (System.currentTimeMillis() + i) + ext;
                }

                byte[] bytes = readBytesLimited(cr, uri, MAX_FILE_BYTES);
                if (bytes != null && bytes.length > 0) {
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    result.add(new PendingDoc(name, mime, bytes.length, b64));
                }
            } catch (Exception ignored) {}
        }
        return result;
    }

    private static String queryDisplayName(ContentResolver cr, Uri uri) {
        try (Cursor cursor = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return cursor.getString(idx);
            }
        } catch (Exception ignored) {}
        return uri.getLastPathSegment();
    }

    private static byte[] readBytesLimited(ContentResolver cr, Uri uri, int maxBytes) {
        try (InputStream is = cr.openInputStream(uri)) {
            if (is == null) return null;
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int read;
            while ((read = is.read(buf)) != -1) {
                total += read;
                if (total > maxBytes) return null;
                bos.write(buf, 0, read);
            }
            return bos.toByteArray();
        } catch (Exception e) {
            return null;
        }
    }
}
