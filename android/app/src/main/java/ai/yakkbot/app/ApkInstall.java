package ai.yakkbot.app;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Installs an app a bot built (an APK it downloaded from a GitHub Actions build or release).
 * The server hands over a one-off link on 127.0.0.1; this streams it into Android's package
 * installer, which always shows its own "Do you want to install this app?" screen, so the owner
 * decides on the phone itself. Only links to this phone's own YakkBot server are accepted.
 */
final class ApkInstall {
    private static volatile String state = "idle";
    private static volatile String name = "";
    private static volatile int progress = 0;
    private static volatile String error = "";

    private ApkInstall() {}

    static JSONObject status() {
        try { return new JSONObject().put("state", state).put("name", name).put("progress", progress).put("error", error); }
        catch (Exception e) { return new JSONObject(); }
    }

    /** Starts the install. Returns needsPermission when Android first has to let YakkBot install apps. */
    static synchronized JSONObject install(Context ctx, String url, String label) throws Exception {
        if (url == null || !url.startsWith("http://127.0.0.1:")) throw new IllegalArgumentException("Only an APK from this phone's YakkBot can be installed this way.");
        Context c = ctx.getApplicationContext();
        if (Build.VERSION.SDK_INT >= 26 && !c.getPackageManager().canRequestPackageInstalls()) {
            Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + c.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { c.startActivity(i); } catch (Exception ignored) {}
            return new JSONObject().put("ok", true).put("needsPermission", true);
        }
        if ("downloading".equals(state) || "installing".equals(state)) throw new IllegalStateException("Another app is being installed. Try again in a moment.");
        state = "downloading"; progress = 0; error = ""; name = label == null ? "app.apk" : label;
        new Thread(() -> {
            try {
                PackageInstaller pi = c.getPackageManager().getPackageInstaller();
                PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                int id = pi.createSession(params);
                try (PackageInstaller.Session s = pi.openSession(id)) {
                    HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
                    h.setConnectTimeout(15000); h.setReadTimeout(60000);
                    long total = h.getContentLengthLong();
                    try (InputStream in = h.getInputStream(); OutputStream out = s.openWrite("app.apk", 0, total > 0 ? total : -1)) {
                        byte[] buf = new byte[1 << 16];
                        long done = 0; int n;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n); done += n;
                            if (total > 0) progress = (int) (done * 100 / total);
                        }
                        s.fsync(out);
                    }
                    state = "installing";
                    Intent done = new Intent(c, Receiver.class);
                    int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                    s.commit(PendingIntent.getBroadcast(c, 8, done, flags).getIntentSender());
                }
            } catch (Exception e) {
                state = "failed"; error = String.valueOf(e.getMessage());
            }
        }, "yakk-apk-install").start();
        return new JSONObject().put("ok", true).put("started", true);
    }

    /** Android asks the owner to confirm (always, for an app it doesn't know), then reports back here. */
    public static final class Receiver extends BroadcastReceiver {
        @Override public void onReceive(Context c, Intent i) {
            int status = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = i.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) { confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); c.startActivity(confirm); }
            } else if (status == PackageInstaller.STATUS_SUCCESS) {
                state = "done";
            } else {
                state = "failed";
                String msg = i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
                error = status == PackageInstaller.STATUS_FAILURE_CONFLICT
                        ? "An app with the same name is already installed with a different signature. Uninstall it first."
                        : status == PackageInstaller.STATUS_FAILURE_ABORTED ? "The install was cancelled." : (msg == null ? "The app did not install." : msg);
            }
        }
    }
}
