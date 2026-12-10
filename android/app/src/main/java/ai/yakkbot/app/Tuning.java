package ai.yakkbot.app;

import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.StatFs;

import org.json.JSONObject;

import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/**
 * A look at this phone or tablet, so the on-device model gets what this device can give right now:
 * the fast processor cores (phones mix fast and power-saving ones), fewer when the battery is low or
 * it runs hot, so it neither drains nor throttles.
 */
final class Tuning {
    private Tuning() {}

    /** Highest speed (kHz) of each core; 0 where Android does not say. */
    static List<Long> coreSpeeds() {
        List<Long> out = new ArrayList<>();
        int n = Runtime.getRuntime().availableProcessors();
        for (int i = 0; i < Math.max(n, 16); i++) {
            File f = new File("/sys/devices/system/cpu/cpu" + i + "/cpufreq/cpuinfo_max_freq");
            if (!f.exists()) { if (i >= n) break; out.add(0L); continue; }
            try { out.add(Long.parseLong(new String(Files.readAllBytes(f.toPath())).trim())); } catch (Exception e) { out.add(0L); }
        }
        return out;
    }

    /** Cores within 70% of the fastest one. */
    static int fastCores() {
        List<Long> s = coreSpeeds();
        long top = 0;
        int known = 0;
        for (long v : s) if (v > 0) { known++; top = Math.max(top, v); }
        if (known < 2) return Runtime.getRuntime().availableProcessors();
        int fast = 0;
        for (long v : s) if (v > 0 && v >= top * 0.7) fast++;
        return Math.max(1, fast);
    }

    static JSONObject battery(Context ctx) throws Exception {
        Intent b = ctx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (b == null) return null;
        int level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
        int status = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
        int temp = b.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0);
        boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL;
        JSONObject o = new JSONObject().put("percent", level >= 0 ? Math.round(100f * level / Math.max(1, scale)) : -1).put("charging", charging);
        if (temp > 0) o.put("tempC", temp / 10.0);
        return o;
    }

    /** Android's thermal status: 0 none … 6 shutdown; -1 when this Android does not say. */
    static int heat(Context ctx) {
        if (Build.VERSION.SDK_INT < 29) return -1;
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        return pm == null ? -1 : pm.getCurrentThermalStatus();
    }

    static boolean tablet(Context ctx) {
        return ctx.getResources().getConfiguration().smallestScreenWidthDp >= 600
                || (ctx.getResources().getConfiguration().screenLayout & Configuration.SCREENLAYOUT_SIZE_MASK) >= Configuration.SCREENLAYOUT_SIZE_LARGE;
    }

    /** Threads for the model engine right now, and why (in plain words). */
    static Object[] threads(Context ctx) {
        int fast = Math.max(2, Math.min(8, fastCores()));
        JSONObject b = null;
        try { b = battery(ctx); } catch (Exception ignored) { }
        int h = heat(ctx);
        double temp = b != null ? b.optDouble("tempC", 0) : 0;
        boolean charging = b != null && b.optBoolean("charging");
        int pct = b != null ? b.optInt("percent", 100) : 100;
        if (h >= PowerManager.THERMAL_STATUS_MODERATE || temp >= 42) return new Object[]{Math.max(2, fast / 2), "running warm, so it takes it easy"};
        if (!charging && pct >= 0 && pct <= 20) return new Object[]{Math.max(2, fast / 2), "battery low, so it saves power"};
        if (charging) return new Object[]{fast, "charging, so all the fast cores"};
        return new Object[]{Math.max(2, Math.min(fast, 6)), "on battery, the fast cores"};
    }

    static JSONObject profile(Context ctx) throws Exception {
        ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(mi);
        StatFs fs = new StatFs(ctx.getFilesDir().getAbsolutePath());
        Object[] t = threads(ctx);
        PackageManager pm = ctx.getPackageManager();
        boolean vulkan = pm.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_LEVEL);
        String chip = Build.VERSION.SDK_INT >= 31 ? Build.SOC_MANUFACTURER + " " + Build.SOC_MODEL : Build.HARDWARE;
        return new JSONObject()
                .put("kind", tablet(ctx) ? "tablet" : "phone")
                .put("os", "Android " + Build.VERSION.RELEASE)
                .put("device", Build.MANUFACTURER + " " + Build.MODEL)
                .put("chip", chip)
                .put("cores", Runtime.getRuntime().availableProcessors())
                .put("fastCores", fastCores())
                .put("ramGb", mi.totalMem / 1e9)
                .put("freeRamGb", mi.availMem / 1e9)
                .put("storageFreeGb", fs.getAvailableBytes() / 1e9)
                .put("battery", battery(ctx) == null ? JSONObject.NULL : battery(ctx))
                .put("heat", heat(ctx))
                // The engine in this app runs on the processor; Vulkan is noted for a later build.
                .put("gpu", new JSONObject().put("kind", vulkan ? "vulkan" : "none").put("used", false))
                .put("threads", t[0])
                .put("threadsWhy", t[1])
                .put("appVersion", BuildConfig.VERSION_NAME);
    }
}
