package in.qrprintdesk.customer;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;

import java.util.Collections;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/**
 * Ultra-lightweight native QR code scanner powered directly by Android Camera + zxing:core.
 * Keeps total APK footprint under 1 MB with zero bloated camera library dependencies.
 */
@SuppressWarnings("deprecation")
public class QrScanActivity extends Activity implements SurfaceHolder.Callback, Camera.PreviewCallback {
    public static final String EXTRA_QR_VALUE = "qr_value";
    private static final int REQ_CAMERA = 201;

    private Camera camera;
    private SurfaceView surfaceView;
    private MultiFormatReader qrReader;
    private boolean scanning = true;
    private long lastDecodeAt = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        qrReader = new MultiFormatReader();
        qrReader.setHints(hints);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        surfaceView = new SurfaceView(this);
        surfaceView.getHolder().addCallback(this);
        root.addView(surfaceView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT
        ));

        // Minimal viewfinder frame box
        View box = new View(this);
        android.graphics.drawable.GradientDrawable border = new android.graphics.drawable.GradientDrawable();
        border.setStroke(6, Color.parseColor("#3B82F6"));
        border.setCornerRadius(24f);
        border.setColor(Color.TRANSPARENT);
        box.setBackground(border);
        int sizePx = Math.round(240 * getResources().getDisplayMetrics().density);
        FrameLayout.LayoutParams boxLp = new FrameLayout.LayoutParams(sizePx, sizePx, Gravity.CENTER);
        root.addView(box, boxLp);

        LinearLayout overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER_HORIZONTAL);
        overlay.setPadding(40, 80, 40, 60);

        TextView title = new TextView(this);
        title.setText("Scan Print Store QR");
        title.setTextColor(Color.WHITE);
        title.setTextSize(19f);
        title.setTypeface(null, Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        overlay.addView(title);

        TextView sub = new TextView(this);
        sub.setText("Point camera at the shop's QR code");
        sub.setTextColor(Color.parseColor("#CBD5E1"));
        sub.setTextSize(13f);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, 8, 0, 0);
        overlay.addView(sub);

        root.addView(overlay, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP
        ));

        Button cancelBtn = new Button(this);
        cancelBtn.setText("Cancel");
        cancelBtn.setTextColor(Color.WHITE);
        cancelBtn.setBackgroundColor(Color.parseColor("#CC0F172A"));
        cancelBtn.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });
        FrameLayout.LayoutParams cancelLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL
        );
        cancelLp.bottomMargin = Math.round(40 * getResources().getDisplayMetrics().density);
        root.addView(cancelBtn, cancelLp);

        setContentView(root);

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                startCameraPreview(surfaceView.getHolder());
            } else {
                Toast.makeText(this, "Camera permission needed to scan QR code", Toast.LENGTH_SHORT).show();
                finish();
            }
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCameraPreview(holder);
        }
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        if (camera != null && holder.getSurface() != null) {
            try {
                camera.stopPreview();
                camera.setPreviewDisplay(holder);
                camera.setPreviewCallback(this);
                camera.startPreview();
            } catch (Exception ignored) {}
        }
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        releaseCamera();
    }

    private void startCameraPreview(SurfaceHolder holder) {
        if (holder == null || holder.getSurface() == null) return;
        releaseCamera();
        try {
            camera = Camera.open(Camera.CameraInfo.CAMERA_FACING_BACK);
            if (camera == null) camera = Camera.open();
            if (camera == null) return;

            camera.setDisplayOrientation(90);
            Camera.Parameters params = camera.getParameters();
            List<String> focusModes = params.getSupportedFocusModes();
            if (focusModes != null) {
                if (focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                    params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
                } else if (focusModes.contains(Camera.Parameters.FOCUS_MODE_AUTO)) {
                    params.setFocusMode(Camera.Parameters.FOCUS_MODE_AUTO);
                }
            }
            camera.setParameters(params);
            camera.setPreviewDisplay(holder);
            camera.setPreviewCallback(this);
            camera.startPreview();
        } catch (Exception e) {
            Toast.makeText(this, "Could not open camera", Toast.LENGTH_SHORT).show();
            finish();
        }
    }

    @Override
    public void onPreviewFrame(byte[] data, Camera cam) {
        if (!scanning || data == null || cam == null) return;
        long now = System.currentTimeMillis();
        if (now - lastDecodeAt < 180) return;
        lastDecodeAt = now;

        try {
            Camera.Size size = cam.getParameters().getPreviewSize();
            int w = size.width;
            int h = size.height;
            int boxW = Math.min(w, (int) (w * 0.72f));
            int boxH = Math.min(h, (int) (h * 0.72f));
            int left = (w - boxW) / 2;
            int top = (h - boxH) / 2;

            PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(
                data, w, h, left, top, boxW, boxH, false
            );
            BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
            Result rawResult = qrReader.decodeWithState(bitmap);
            if (rawResult != null && rawResult.getText() != null && !rawResult.getText().trim().isEmpty()) {
                scanning = false;
                releaseCamera();
                Intent resIntent = new Intent();
                resIntent.putExtra(EXTRA_QR_VALUE, rawResult.getText().trim());
                setResult(RESULT_OK, resIntent);
                finish();
            }
        } catch (Exception ignored) {
        } finally {
            try { qrReader.reset(); } catch (Exception ignored) {}
        }
    }

    private void releaseCamera() {
        if (camera != null) {
            try {
                camera.setPreviewCallback(null);
                camera.stopPreview();
                camera.release();
            } catch (Exception ignored) {}
            camera = null;
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        releaseCamera();
    }
}
