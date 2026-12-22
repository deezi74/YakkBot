package ai.yakkbot.app;

import android.app.ActivityManager;
import android.app.DownloadManager;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * AI models that run on the phone itself, offline: GGUF files from Hugging Face, run by llama.cpp's
 * OpenAI-compatible server (shipped as libllamaserver.so) on 127.0.0.1. The YakkBot server talks
 * to it like any other provider ("On this phone"). Ported from D-Agent's LocalModels.
 */
final class LocalModels {
    static final int PORT = 8081;

    /**
     * id, name, maker, repo, file, bytes, minimum RAM (GB), tag, note, picture part (mmproj file in the same repo, or
     * null), its bytes. Sizes checked 2026-11-02 (from D-Agent); picture parts checked 2026-12-10. A model's picture
     * part is saved as "mmproj-<model file>"; with it, the model can look at photos and screenshots.
     */
    static final Object[][] CATALOG = {
        {"lfm25-1.2b", "LFM2.5 1.2B Instruct", "Liquid AI", "LiquidAI/LFM2.5-1.2B-Instruct-GGUF", "LFM2.5-1.2B-Instruct-Q4_K_M.gguf", 730_895_168L, 3, "Fastest", "Built for phones: replies very fast on the CPU and handles simple tools.", null, 0L},
        {"qwen35-0.8b", "Qwen3.5 0.8B", "Qwen", "bartowski/Qwen_Qwen3.5-0.8B-GGUF", "Qwen_Qwen3.5-0.8B-Q4_K_M.gguf", 579_615_840L, 3, "Tiny", "The smallest of the 2026 Qwen family. Runs on any phone.", "mmproj-Qwen_Qwen3.5-0.8B-f16.gguf", 204_987_104L},
        {"qwen35-2b", "Qwen3.5 2B", "Qwen", "bartowski/Qwen_Qwen3.5-2B-GGUF", "Qwen_Qwen3.5-2B-Q4_K_M.gguf", 1_396_198_496L, 4, "Best balance", "The best pick for most phones: reliable with tools, web search and phone controls.", "mmproj-Qwen_Qwen3.5-2B-f16.gguf", 668_227_136L},
        {"lfm25-vl-1.6b", "LFM2.5 VL 1.6B", "Liquid AI", "LiquidAI/LFM2.5-VL-1.6B-GGUF", "LFM2.5-VL-1.6B-Q4_K_M.gguf", 730_896_256L, 3, "Sees pictures", "Small and quick, made for photos and screenshots. Comes with its picture part.", "mmproj-LFM2.5-VL-1.6b-Q8_0.gguf", 583_109_888L},
        {"lfm25-2.6b", "LFM2.5 2.6B", "Liquid AI", "LiquidAI/LFM2.5-2.6B-GGUF", "LFM2.5-2.6B-Q4_K_M.gguf", 1_674_455_040L, 4, "Quick agent", "Fast like the 1.2B but noticeably smarter.", null, 0L},
        {"gemma4-e2b", "Gemma 4 E2B", "Google", "bartowski/google_gemma-4-E2B-it-GGUF", "google_gemma-4-E2B-it-Q4_K_M.gguf", 3_462_680_032L, 6, "Natural writer", "Google's 2026 phone model with built-in tool calling.", "mmproj-google_gemma-4-E2B-it-f16.gguf", 985_653_760L},
        {"qwen35-4b", "Qwen3.5 4B", "Qwen", "bartowski/Qwen_Qwen3.5-4B-GGUF", "Qwen_Qwen3.5-4B-Q4_K_M.gguf", 3_013_027_808L, 8, "Smartest for 8 GB", "Much stronger research and planning. Best with 8 GB of RAM or more.", "mmproj-Qwen_Qwen3.5-4B-f16.gguf", 672_423_488L},
        {"nemotron-bolt-e4b", "Nemotron 3.5 Bolt E4B", "NVIDIA", "unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF", "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf", 5_060_482_240L, 8, "Best tool user", "Tuned for fast, multi-step tool use. Needs 8 GB of RAM or more.", "mmproj-Q8_0.gguf", 559_875_776L},
        {"gemma4-e4b", "Gemma 4 E4B", "Google", "bartowski/google_gemma-4-E4B-it-GGUF", "google_gemma-4-E4B-it-Q4_K_M.gguf", 5_405_170_144L, 8, "Best writing", "The most natural chat and writing of these.", "mmproj-google_gemma-4-E4B-it-f16.gguf", 990_372_352L},
        {"qwen35-9b", "Qwen3.5 9B", "Qwen", "bartowski/Qwen_Qwen3.5-9B-GGUF", "Qwen_Qwen3.5-9B-Q4_K_M.gguf", 6_169_341_984L, 12, "Flagship only", "Closest to a cloud model. Needs 12 GB of RAM and patience.", "mmproj-Qwen_Qwen3.5-9B-f16.gguf", 918_165_952L},
        {"twil-8b", "TwIL 8B", "webAI", "webAI-Official/TwIL-8B", "TwIL-8B-Q4_K_M-balanced.gguf", 5_347_917_568L, 10, "Math and code", "webAI's reasoning model built on IBM Granite 4.2 8B: strongest here at math, code and following instructions. It thinks before every answer, so it is slow on a phone. Text only; free for non-commercial use.", null, 0L},
        {"mellum21-12b", "Mellum2.1 Instruct 12B-A2.5B", "JetBrains", "JetBrains/Mellum2.1-12B-A2.5B-Instruct-GGUF", "Mellum2.1-12B-A2.5B-Instruct-Q4_K_M.gguf", 8_071_294_048L, 12, "Coding", "Made by JetBrains for coding agents: trained to fix real projects with shell and file tools (JetBrains reports 40% on SWE-bench Verified). Only 2.5B of its 12B parameters work at a time, so it runs about as fast as a 3B model, but it needs about 9 GB of memory. Text only; Apache 2.0.", null, 0L},
        {"qwen35-2b-unc", "Qwen3.5 2B Uncensored", "huihui-ai (abliterated)", "mradermacher/Huihui-Qwen3.5-2B-abliterated-GGUF", "Huihui-Qwen3.5-2B-abliterated.Q4_K_M.gguf", 1_270_809_024L, 4, "Uncensored", "Refusals removed from Qwen3.5 2B. Answers what the normal one turns down; double-check its facts.", "Huihui-Qwen3.5-2B-abliterated.mmproj-Q8_0.gguf", 364_664_448L},
        {"gemma4-e2b-unc", "Gemma 4 E2B Uncensored", "huihui-ai (abliterated)", "huihui-ai/Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-GGUF", "Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-Q4_K.gguf", 3_416_118_240L, 6, "Uncensored", "Refusals removed from Gemma 4 E2B. Natural writing with fewer limits.", "mmproj-model-bf16.gguf", 986_833_408L},
        {"qwen35-4b-unc", "Qwen3.5 4B Uncensored", "huihui-ai (abliterated)", "mradermacher/Huihui-Qwen3.5-4B-abliterated-GGUF", "Huihui-Qwen3.5-4B-abliterated.Q4_K_M.gguf", 2_707_514_688L, 8, "Uncensored", "Refusals removed from Qwen3.5 4B. Best uncensored pick for 8 GB phones.", "Huihui-Qwen3.5-4B-abliterated.mmproj-Q8_0.gguf", 366_894_720L},
        {"qwen35-9b-unc", "Qwen3.5 9B Uncensored", "huihui-ai (abliterated)", "mradermacher/Huihui-Qwen3.5-9B-abliterated-GGUF", "Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf", 5_627_045_248L, 12, "Uncensored", "Refusals removed from Qwen3.5 9B. Needs 12 GB of RAM and patience.", "Huihui-Qwen3.5-9B-abliterated.mmproj-Q8_0.gguf", 624_229_760L},
        {"llama32-3b-unc", "Llama 3.2 3B Uncensored", "Meta (uncensored by chuanli11)", "bartowski/Llama-3.2-3B-Instruct-uncensored-GGUF", "Llama-3.2-3B-Instruct-uncensored-Q4_K_M.gguf", 2_241_003_904L, 4, "Uncensored", "The one PrivateLM uses: Llama 3.2 3B with refusals removed. Answers without thinking first, so it replies quickly. Meta’s Llama license.", null, 0L},
        {"dolphin3-qwen25-1.5b", "Dolphin 3.0 Qwen2.5 1.5B", "Cognitive Computations", "bartowski/Dolphin3.0-Qwen2.5-1.5B-GGUF", "Dolphin3.0-Qwen2.5-1.5B-Q4_K_M.gguf", 986_051_648L, 3, "Uncensored", "Dolphin, trained to follow any instruction, on Qwen2.5 1.5B. Small and fast; simple tools only.", null, 0L},
        {"smollm2-1.7b-unc", "SmolLM2 1.7B Uncensored", "Hugging Face (uncensored)", "mradermacher/SmolLM2-1.7B-Instruct-Uncensored-GGUF", "SmolLM2-1.7B-Instruct-Uncensored.Q4_K_M.gguf", 1_112_233_344L, 3, "Uncensored", "A tiny, quick chat model with refusals removed. Best for short chats; weak with tools.", null, 0L},
        {"gemma2-2b-abl", "Gemma 2 2B Abliterated", "Google (abliterated)", "bartowski/gemma-2-2b-it-abliterated-GGUF", "gemma-2-2b-it-abliterated-Q4_K_M.gguf", 1_708_582_784L, 4, "Uncensored", "Gemma 2 2B with refusals removed. Writes well; made for chats up to about 8,000 tokens. Google’s Gemma terms.", null, 0L},
    };
    private static final String TITLE = "YakkBot model: ";
    private static final String DESC = "On-phone AI model: ";
    /** Models whose picture part would not load with this engine: they run without it. */
    private static final java.util.Set<String> visionBroken = new java.util.HashSet<>();

    /** Where a model's picture part (mmproj) is kept. */
    File visionFile(String model) { return new File(dir, "mmproj-" + model); }

    /** Download a model from the list, with its picture part when it has one; visionOnly adds just the picture part. */
    void downloadCatalog(String id, boolean visionOnly) throws IOException {
        for (Object[] m : CATALOG) {
            if (!m[0].equals(id)) continue;
            String repo = (String) m[3], file = (String) m[4], proj = (String) m[9];
            if (!visionOnly && !new File(dir, file).isFile()) download("https://huggingface.co/" + repo + "/resolve/main/" + file, file, (String) m[1]);
            if (proj != null && !visionFile(file).isFile()) download("https://huggingface.co/" + repo + "/resolve/main/" + proj, "mmproj-" + file, m[1] + " (picture part)");
            else if (visionOnly) throw new IllegalStateException(proj == null ? m[1] + " cannot look at pictures." : "Its picture part is already downloaded.");
            return;
        }
        throw new IllegalStateException("No model " + id + " in the list.");
    }

    private final Context ctx;
    final File dir;
    private final File server, serverI8mm, serverGpu, log;
    private static Process process;
    private static String runningFile = "";
    private static volatile int runningCtx = 0;
    private static String state = "stopped", error = null;

    LocalModels(Context c) {
        ctx = c.getApplicationContext();
        File ext = ctx.getExternalFilesDir("models");
        dir = ext != null ? ext : new File(ctx.getFilesDir(), "models");
        dir.mkdirs();
        server = new File(ctx.getApplicationInfo().nativeLibraryDir, "libllamaserver.so");
        serverI8mm = new File(ctx.getApplicationInfo().nativeLibraryDir, "libllamaserver_i8mm.so");
        serverGpu = new File(ctx.getApplicationInfo().nativeLibraryDir, "libllamaservergpu.so");
        log = new File(ctx.getCacheDir(), "llama-server.log");
    }

    boolean engineBundled() { return server.isFile(); }

    double ramGb() {
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        ctx.getSystemService(ActivityManager.class).getMemoryInfo(mi);
        return mi.totalMem / 1e9;
    }

    String recommended() {
        double gb = ramGb();
        return gb >= 7.5 ? "qwen35-4b" : gb >= 3.6 ? "qwen35-2b" : "lfm25-1.2b";
    }

    // ---------- what is here ----------

    JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("engine", engineBundled());
        // Which engine parts this phone can use: the faster processor one (i8mm) and the GPU one.
        o.put("i8mm", serverI8mm.isFile() && hasI8mm() && !i8mmBroken);
        o.put("gpu", gpuMissing() == null);
        o.put("gpuMissing", gpuMissing() == null ? "" : gpuMissing());
        Process p = process; // read once: a start or stop elsewhere can change it meanwhile
        boolean alive = p != null && p.isAlive();
        o.put("processor", alive ? runningProcessor : "");
        o.put("ramGb", Math.round(ramGb() * 10) / 10.0);
        o.put("recommended", recommended());
        o.put("state", alive ? state : "running".equals(state) ? "stopped" : state);
        o.put("running", alive ? runningFile : "");
        if (error != null) o.put("error", error);
        // The engine was running and has stopped by itself (the phone closed it, or it crashed): how it ended.
        if (p != null && !alive) {
            try { o.put("exited", new JSONObject().put("code", p.exitValue()).put("tail", logTail(1500))); } catch (Exception ignored) { }
        }
        JSONArray cat = new JSONArray();
        for (Object[] m : CATALOG) {
            cat.put(new JSONObject().put("id", m[0]).put("name", m[1]).put("maker", m[2]).put("repo", m[3]).put("file", m[4])
                    .put("bytes", m[5]).put("minRamGb", m[6]).put("tag", m[7]).put("note", m[8]).put("fits", ramGb() >= ((int) m[6]) - 0.5)
                    .put("vision", m[9] != null ? m[9] : JSONObject.NULL).put("visionBytes", m[10]));
        }
        o.put("catalog", cat);
        o.put("dir", dir.getAbsolutePath());
        try { o.put("profile", Tuning.profile(ctx).put("threadsNow", runningThreads)); } catch (Exception ignored) { }
        JSONArray inst = new JSONArray();
        File[] files = dir.listFiles((d, n) -> n.endsWith(".gguf") && !n.startsWith("mmproj-"));
        if (files != null) for (File f : files) inst.put(new JSONObject().put("file", f.getName()).put("bytes", f.length())
                .put("vision", visionFile(f.getName()).isFile() && !visionBroken.contains(f.getName())));
        o.put("installed", inst);
        o.put("downloads", downloads());
        return o;
    }

    // ---------- downloads (Android's download manager: keeps going with the app closed) ----------

    void download(String url, String fileName, String label) throws IOException {
        if (!fileName.endsWith(".gguf") || fileName.contains("/") || fileName.contains("..")) throw new IOException("Not a .gguf file name.");
        if (!url.startsWith("https://huggingface.co/")) throw new IOException("Models download from huggingface.co only.");
        if (new File(dir, fileName).isFile()) throw new IllegalStateException(fileName + " is already downloaded.");
        DownloadManager dm = ctx.getSystemService(DownloadManager.class);
        DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url))
                .setTitle(TITLE + label)
                .setDescription(DESC + fileName)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalFilesDir(ctx, "models", fileName + ".part")
                .setAllowedOverMetered(true);
        dm.enqueue(r);
    }

    /** Progress of model downloads; finished ones are renamed into place. */
    JSONArray downloads() throws Exception {
        JSONArray out = new JSONArray();
        DownloadManager dm = ctx.getSystemService(DownloadManager.class);
        try (Cursor c = dm.query(new DownloadManager.Query())) {
            while (c != null && c.moveToNext()) {
                String title = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE));
                if (title == null || !title.startsWith(TITLE)) continue;
                // A download that has not started yet has no local file: take the name from its address.
                String local = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                String remote = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_URI));
                String desc = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_DESCRIPTION));
                String name = desc != null && desc.startsWith(DESC) ? desc.substring(DESC.length())
                        : local != null ? Uri.parse(local).getLastPathSegment() : remote != null ? Uri.parse(remote).getLastPathSegment() : null;
                if (name == null) continue;
                if (name.endsWith(".part")) name = name.substring(0, name.length() - 5);
                if (!name.endsWith(".gguf")) continue;
                int status = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                int reason = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                long done = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                long total = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                long id = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_ID));
                if (status == DownloadManager.STATUS_SUCCESSFUL) {
                    File part = new File(dir, name + ".part");
                    if (part.isFile()) part.renameTo(new File(dir, name));
                    dm.remove(id);
                    continue;
                }
                out.put(new JSONObject().put("file", name).put("done", done).put("total", total).put("failed", status == DownloadManager.STATUS_FAILED).put("id", id)
                        .put("state", status == DownloadManager.STATUS_PENDING ? "waiting" : status == DownloadManager.STATUS_PAUSED ? "paused" : status == DownloadManager.STATUS_FAILED ? "failed" : "running")
                        .put("why", status == DownloadManager.STATUS_PAUSED ? pausedWhy(reason) : status == DownloadManager.STATUS_FAILED ? failedWhy(reason) : ""));
            }
        }
        for (java.util.Map.Entry<String, long[]> e : imports.entrySet())
            out.put(new JSONObject().put("file", e.getKey()).put("done", e.getValue()[0]).put("total", e.getValue()[1]).put("failed", false).put("id", -1).put("state", "running").put("why", "Copying from this phone."));
        return out;
    }

    /** Why Android's download manager paused a model download, in plain words. */
    private static String pausedWhy(int reason) {
        switch (reason) {
            case DownloadManager.PAUSED_WAITING_FOR_NETWORK: return "Waiting for a connection.";
            case DownloadManager.PAUSED_QUEUED_FOR_WIFI: return "Waiting for Wi-Fi (Android holds large downloads for Wi-Fi).";
            case DownloadManager.PAUSED_WAITING_TO_RETRY: return "The connection dropped; Android will try again shortly.";
            default: return "Paused by Android.";
        }
    }

    private static String failedWhy(int reason) {
        switch (reason) {
            case DownloadManager.ERROR_INSUFFICIENT_SPACE: return "Not enough free storage on the phone.";
            case DownloadManager.ERROR_DEVICE_NOT_FOUND: return "No storage was available for the download.";
            case DownloadManager.ERROR_CANNOT_RESUME: return "The download could not be resumed. Clear it and try again.";
            case DownloadManager.ERROR_HTTP_DATA_ERROR: return "The connection failed partway. Clear it and try again.";
            default: return reason >= 400 && reason < 600 ? "Hugging Face answered with error " + reason + "." : "";
        }
    }

    // ---------- a model file that is already on the phone (from another app, Downloads, a memory card) ----------

    /** Files being copied in, by name: bytes copied and total. */
    private static final java.util.Map<String, long[]> imports = new java.util.concurrent.ConcurrentHashMap<>();

    /** Copy a picked .gguf into the models folder in the background. Returns what to tell the user. */
    String importFile(Uri uri) throws Exception {
        String name = null;
        long size = -1;
        try (Cursor c = ctx.getContentResolver().query(uri, new String[]{android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) { name = c.getString(0); if (!c.isNull(1)) size = c.getLong(1); }
        }
        if (name == null || !name.toLowerCase().endsWith(".gguf")) throw new IllegalStateException("Pick a model file (a name ending in .gguf).");
        name = name.replaceAll("[^A-Za-z0-9._+-]", "_");
        if (name.startsWith("mmproj")) throw new IllegalStateException("That is a picture part, not a model. Pick the model file itself.");
        File dest = new File(dir, name);
        if (dest.isFile() || imports.containsKey(name)) throw new IllegalStateException(name + " is already here.");
        if (size > 0 && dir.getUsableSpace() < size + 200_000_000L) throw new IllegalStateException("Not enough free storage to add " + name + ".");
        final String file = name;
        final long total = size;
        imports.put(file, new long[]{0, total});
        new Thread(() -> {
            File part = new File(dir, file + ".part");
            try (InputStream in = ctx.getContentResolver().openInputStream(uri); java.io.OutputStream out = new java.io.FileOutputStream(part)) {
                if (in == null) throw new IOException("The file could not be opened.");
                byte[] buf = new byte[1 << 20];
                int n;
                long done = 0;
                while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); done += n; imports.put(file, new long[]{done, total}); }
                out.close();
                if (!part.renameTo(new File(dir, file))) throw new IOException("Could not save " + file + ".");
            } catch (Exception e) {
                part.delete();
                android.util.Log.w("YakkBot", "model import failed: " + e);
            } finally {
                imports.remove(file);
            }
        }, "model-import").start();
        return "Adding " + file + ". It shows under On-device models when it's copied.";
    }

    void cancel(String fileName) throws Exception {
        JSONArray d = downloads();
        DownloadManager dm = ctx.getSystemService(DownloadManager.class);
        for (int i = 0; i < d.length(); i++) if (d.getJSONObject(i).getString("file").equals(fileName)) dm.remove(d.getJSONObject(i).getLong("id"));
        new File(dir, fileName + ".part").delete();
    }

    void delete(String fileName) {
        File f = new File(dir, fileName);
        if (!f.getParentFile().equals(dir) || !fileName.endsWith(".gguf")) throw new IllegalStateException("Not a model file.");
        if (fileName.equals(runningFile)) stop();
        f.delete();
        visionFile(fileName).delete();
    }

    // ---------- Hugging Face ----------

    JSONArray search(String query) throws Exception {
        String q = URLEncoder.encode(query.trim(), "UTF-8");
        JSONArray raw = new JSONArray(get("https://huggingface.co/api/models?search=" + q + "&filter=gguf&sort=downloads&direction=-1&limit=25"));
        JSONArray out = new JSONArray();
        for (int i = 0; i < raw.length(); i++) {
            JSONObject m = raw.getJSONObject(i);
            out.put(new JSONObject().put("repo", m.optString("id", m.optString("modelId"))).put("downloads", m.optLong("downloads")).put("likes", m.optLong("likes")));
        }
        return out;
    }

    JSONArray files(String repoOrUrl) throws Exception {
        String repo = repoOrUrl.trim().replaceFirst("^https?://", "").replaceFirst("^huggingface\\.co/", "");
        String[] parts = repo.split("/");
        if (parts.length < 2) throw new IllegalStateException("Use owner/name, like bartowski/Qwen_Qwen3.5-2B-GGUF");
        repo = parts[0] + "/" + parts[1];
        JSONArray raw = new JSONArray(get("https://huggingface.co/api/models/" + repo + "/tree/main?recursive=true"));
        List<JSONObject> list = new ArrayList<>();
        for (int i = 0; i < raw.length(); i++) {
            JSONObject f = raw.getJSONObject(i);
            String path = f.optString("path");
            if (!path.toLowerCase().endsWith(".gguf") || path.toLowerCase().contains("mmproj")) continue;
            long size = f.has("lfs") ? f.getJSONObject("lfs").optLong("size", f.optLong("size")) : f.optLong("size");
            list.add(new JSONObject().put("repo", repo).put("path", path).put("file", path.substring(path.lastIndexOf('/') + 1)).put("bytes", size)
                    .put("url", "https://huggingface.co/" + repo + "/resolve/main/" + path));
        }
        list.sort((a, b) -> Long.compare(a.optLong("bytes"), b.optLong("bytes")));
        return new JSONArray(list);
    }

    private static String get(String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setRequestProperty("User-Agent", "YakkBot");
        try {
            if (c.getResponseCode() != 200) throw new IOException("Hugging Face answered HTTP " + c.getResponseCode());
            try (InputStream in = c.getInputStream()) { return new String(in.readAllBytes(), StandardCharsets.UTF_8); }
        } finally { c.disconnect(); }
    }

    // ---------- running a model ----------

    /** Starts llama-server with this model unless it already runs it, and waits until it answers. */
    private int runningThreads = 0;

    /** The Speed settings the engine is running with, to restart it when they change. */
    private static String runningSpeed = "";

    /**
     * One lock for every LocalModels object: the engine (process and what it runs) is shared, so a stop
     * from one (the app leaving the screen) must not land in the middle of another one's start.
     */
    private static final Object LOCK = new Object();

    void use(String fileName, int contextSize) throws Exception { use(fileName, contextSize, null, null); }

    /** Speed › "Free memory in the background": kept here, because the app acts on it by itself. */
    void saveSpeed(JSONObject speed) {
        if (speed == null) return;
        ctx.getSharedPreferences("yakk_models", Context.MODE_PRIVATE).edit().putBoolean("unloadInBackground", speed.optBoolean("unloadInBackground")).apply();
    }

    static boolean unloadInBackground(Context c) { return c.getSharedPreferences("yakk_models", Context.MODE_PRIVATE).getBoolean("unloadInBackground", false); }

    /** Engine options the server may pass on, with the values each may take. Anything else is dropped. */
    private static final java.util.Map<String, String> ALLOWED = java.util.Map.of(
            "--cache-type-k", "f16|q8_0|q4_0", "--cache-type-v", "f16|q8_0|q4_0", "--flash-attn", "on|off|auto",
            "--load-mode", "auto|mmap|mlock|mmap\\+mlock|none", "-b", "\\d{2,4}", "-ub", "\\d{2,4}", "--cache-reuse", "\\d{1,4}");

    static List<String> safeArgs(JSONArray args) {
        List<String> out = new ArrayList<>();
        if (args == null) return out;
        for (int i = 0; i + 1 < args.length(); i += 2) {
            String flag = args.optString(i), value = args.optString(i + 1);
            String pattern = ALLOWED.get(flag);
            if (pattern != null && value.matches(pattern)) { out.add(flag); out.add(value); }
        }
        return out;
    }

    /** The fast cores as a hex mask for llama.cpp's --cpu-mask, or null when they cannot be told apart. */
    static String fastCoreMask() {
        List<Long> s = Tuning.coreSpeeds();
        long top = 0;
        for (long v : s) top = Math.max(top, v);
        if (top <= 0) return null;
        java.math.BigInteger mask = java.math.BigInteger.ZERO;
        int n = 0;
        for (int i = 0; i < s.size(); i++) if (s.get(i) >= top * 0.7) { mask = mask.setBit(i); n++; }
        return n == 0 || n == s.size() ? null : mask.toString(16);
    }

    /** The processor (cpu or gpu) the running model is on, and why the GPU was not used when it was asked for. */
    private static String runningProcessor = "cpu";
    private static String gpuError = "";
    /** The i8mm engine would not start on this phone (it reports the instructions but cannot run them). */
    private static boolean i8mmBroken = false;

    /** The phone's processor has the Armv8.6 int8 matrix instructions (Snapdragon 8 Gen 1 and newer, Tensor, ...). */
    static boolean hasI8mm() {
        try {
            for (String line : java.nio.file.Files.readAllLines(new File("/proc/cpuinfo").toPath())) {
                if (line.startsWith("Features") && (" " + line.substring(line.indexOf(':') + 1) + " ").contains(" i8mm ")) return true;
            }
        } catch (Exception ignored) { }
        return false;
    }

    /** The phone's own OpenCL driver, which the GPU engine needs (Qualcomm Adreno phones have one). */
    static String openClDir() {
        for (String d : new String[]{"/vendor/lib64", "/system/vendor/lib64", "/system/lib64"}) if (new File(d, "libOpenCL.so").exists()) return d;
        return null;
    }

    /** The fastest processor engine this phone can run. */
    private File cpuEngine() { return serverI8mm.isFile() && !i8mmBroken && hasI8mm() ? serverI8mm : server; }

    /** Why the GPU cannot be used on this phone, or null when it can. */
    String gpuMissing() {
        if (!serverGpu.isFile()) return "This version of the app has no GPU engine part.";
        if (!hasI8mm()) return "The GPU engine needs a newer processor than this phone has.";
        if (openClDir() == null) return "This phone has no OpenCL driver for its GPU (most Qualcomm Snapdragon phones do).";
        return null;
    }

    private List<String> command(File engine, File f, int contextSize, int threads, boolean fullPriority, String mask, boolean gpu, boolean withVision, List<String> extra) {
        return command(engine, f, contextSize, threads, fullPriority, mask, gpu, withVision, extra, templateFor(f));
    }

    private List<String> command(File engine, File f, int contextSize, int threads, boolean fullPriority, String mask, boolean gpu, boolean withVision, List<String> extra, File template) {
        List<String> cmd = new ArrayList<>();
        // Speed › Full priority: without "nice" the model gets the processor as much as the app does.
        if (!fullPriority && new File("/system/bin/nice").canExecute()) { cmd.add("/system/bin/nice"); cmd.add("-n"); cmd.add("10"); }
        cmd.addAll(List.of(engine.getAbsolutePath(), "-m", f.getAbsolutePath(), "--host", "127.0.0.1", "--port", String.valueOf(PORT),
                "-c", String.valueOf(contextSize), "-t", String.valueOf(threads), "--jinja", "--no-webui", "-np", "1", "-a", f.getName()));
        // On the GPU: all of the model's layers there (llama.cpp keeps on the processor what the GPU cannot do).
        if (gpu) { cmd.add("-ngl"); cmd.add("99"); }
        // A model whose own chat template cannot take a system prompt or tool calls gets a fixed one.
        if (template != null) { cmd.add("--chat-template-file"); cmd.add(template.getAbsolutePath()); }
        // Its picture part, when downloaded: then the model can look at photos and screenshots.
        if (withVision) { cmd.add("--mmproj"); cmd.add(visionFile(f.getName()).getAbsolutePath()); }
        cmd.addAll(extra);
        // Speed › Fast cores only: keep the model's threads on the fast cores.
        if (mask != null) { cmd.add("-C"); cmd.add(mask); cmd.add("-Cb"); cmd.add(mask); cmd.add("--cpu-strict"); cmd.add("1"); }
        return cmd;
    }

    private Process launch(List<String> cmd, boolean gpu) throws IOException {
        ProcessBuilder pb = new ProcessBuilder(cmd).redirectErrorStream(true).redirectOutput(log);
        String lib = ctx.getApplicationInfo().nativeLibraryDir;
        String cl = gpu ? openClDir() : null;
        pb.environment().put("LD_LIBRARY_PATH", cl != null ? lib + ":" + cl : lib);
        return pb.start();
    }

    /**
     * Starts llama-server with this model unless it already runs it, and waits until it answers.
     * Returns the processor it runs on ("cpu" or "gpu"); Speed › Processor asks for one in speed.processor.
     */
    String use(String fileName, int contextSize, JSONObject speed, JSONArray args) throws Exception {
        synchronized (LOCK) { return useLocked(fileName, contextSize, speed, args); }
    }

    private String useLocked(String fileName, int contextSize, JSONObject speed, JSONArray args) throws Exception {
        if (!engineBundled()) throw new IllegalStateException("This build has no on-phone model engine.");
        File f = new File(dir, fileName);
        if (!f.isFile()) throw new IllegalStateException("The model " + fileName + " is not downloaded. Download it in Settings > On-phone models.");
        saveSpeed(speed);
        List<String> extra = safeArgs(args);
        int chosenThreads = speed != null ? Math.max(0, Math.min(64, speed.optInt("threads", 0))) : 0;
        boolean fastOnly = speed != null && speed.optBoolean("fastCoresOnly");
        boolean fullPriority = speed != null && speed.optBoolean("fullPriority");
        boolean wantGpu = speed != null && "gpu".equals(speed.optString("processor"));
        // The engine stopped by itself while running this model: note how, and start it one step safer
        // (not for the phone closing it to free memory, which says nothing about the engine).
        lastCrash = null;
        if (process != null && !process.isAlive() && fileName.equals(runningFile)) {
            int code = process.exitValue();
            String tail = logTail(1500);
            boolean memoryKill = code == 137 || code == 9;
            int was = safeLevel.containsKey(fileName) ? safeLevel.get(fileName) : 0;
            int next = memoryKill ? was : "gpu".equals(runningEngine) ? Math.max(was, 1) : "i8mm".equals(runningEngine) ? Math.max(was, 2) : 3;
            safeLevel.put(fileName, next);
            lastCrash = new JSONObject().put("code", code).put("tail", tail).put("engine", runningEngine).put("level", next).put("memory", memoryKill);
        }
        int level = safeLevel.containsKey(fileName) ? safeLevel.get(fileName) : 0;
        if (level >= 1) wantGpu = false;
        if (level >= 3) { extra = new ArrayList<>(); fastOnly = false; }
        String sig = extra + "|" + chosenThreads + "|" + fastOnly + "|" + fullPriority + "|" + wantGpu + "|" + level;
        if (process != null && process.isAlive() && fileName.equals(runningFile) && contextSize == runningCtx && sig.equals(runningSpeed) && healthy()) return runningProcessor;
        stop();
        state = "starting";
        error = null;
        gpuError = "";
        boolean gpu = false;
        if (wantGpu) {
            String missing = gpuMissing();
            // On a phone the GPU shares the memory, and the model is copied into the GPU's buffers.
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            ctx.getSystemService(ActivityManager.class).getMemoryInfo(mi);
            if (missing == null && mi.availMem > 0 && f.length() * 1.3 > mi.availMem) missing = "Not enough free memory to copy the model to the GPU.";
            if (missing != null) gpuError = missing; else gpu = true;
        }
        // The fast cores, fewer when the battery is low or the phone runs hot (see Tuning). At a lower
        // priority, so the app and the phone stay responsive while it thinks.
        // Speed › Threads, when picked, instead.
        int threads = chosenThreads > 0 ? chosenThreads : (int) Tuning.threads(ctx)[0];
        runningThreads = threads;
        String mask = fastOnly ? fastCoreMask() : null;
        boolean withVision = visionFile(fileName).isFile() && !visionBroken.contains(fileName);
        File engine = gpu ? serverGpu : level >= 2 ? server : cpuEngine();
        if (level >= 1 && speed != null && "gpu".equals(speed.optString("processor"))) gpuError = "The GPU engine stopped while running this model, so it runs on the processor until YakkBot restarts.";
        List<String> cmd = command(engine, f, contextSize, threads, fullPriority, mask, gpu, withVision, extra);
        runningSpeed = sig;
        process = launch(cmd, gpu);
        runningFile = fileName;
        runningCtx = contextSize;
        long deadline = System.currentTimeMillis() + 180_000;
        boolean retried = false;
        while (System.currentTimeMillis() < deadline) {
            if (process == null) throw new IllegalStateException("The on-phone model was stopped while it was loading.");
            if (!process.isAlive()) {
                String tail = logTail(600);
                int code = process.exitValue();
                // The GPU could not run it: carry on with the processor (the YakkBot server remembers why).
                if (gpu) {
                    gpu = false;
                    gpuError = "The GPU could not run this model" + (tail.isEmpty() ? "." : ": " + Linux.tail(tail, 200));
                    engine = cpuEngine();
                    cmd = command(engine, f, contextSize, threads, fullPriority, mask, false, withVision, extra);
                    process = launch(cmd, false);
                    deadline = System.currentTimeMillis() + 180_000;
                    continue;
                }
                // The faster processor engine cannot run here after all (an illegal instruction): use the standard one.
                if (engine == serverI8mm && (code == 132 || code == 4 || tail.contains("Illegal instruction") || tail.trim().isEmpty())) {
                    i8mmBroken = true;
                    engine = server;
                    cmd = command(engine, f, contextSize, threads, fullPriority, mask, false, withVision, extra);
                    process = launch(cmd, false);
                    continue;
                }
                // A picture part this engine cannot load should not stop the model itself: run it without one.
                if (withVision) {
                    withVision = false;
                    visionBroken.add(fileName);
                    cmd = command(engine, f, contextSize, threads, fullPriority, mask, gpu, false, extra);
                    process = launch(cmd, gpu);
                    continue;
                }
                if (!retried && tail.contains("no-webui")) {
                    retried = true;
                    cmd.remove("--no-webui");
                    process = launch(cmd, gpu);
                    continue;
                }
                state = "failed";
                error = tail.isEmpty() ? "The model server stopped." : tail;
                throw new IllegalStateException("The on-phone model could not start (often: not enough free memory; try a smaller model). " + Linux.tail(tail, 300));
            }
            if (healthy()) {
                state = "running";
                runningProcessor = gpu ? "gpu" : "cpu";
                runningEngine = gpu ? "gpu" : engine == serverI8mm ? "i8mm" : "standard";
                return runningProcessor;
            }
            Thread.sleep(700);
        }
        stop();
        state = "failed";
        throw new IllegalStateException("The on-phone model took too long to load. Try a smaller model.");
    }

    /** Which engine build runs the model now: "gpu", "i8mm" (the faster processor one) or "standard". */
    private static String runningEngine = "";
    /** How much safer each model starts after the engine stopped on it: 1 no GPU, 2 the standard engine, 3 also no Speed options. */
    private static final java.util.Map<String, Integer> safeLevel = new java.util.HashMap<>();
    /** How the engine ended before this start, when it stopped by itself (null otherwise). */
    private static JSONObject lastCrash = null;
    static JSONObject lastCrash() { return lastCrash; }
    static String runningEngine() { return runningEngine; }

    // ---------- chat templates ----------

    /** Fixed chat templates, by model file (path, size and date), worked out once. */
    private static final java.util.Map<String, String> templateChoice = new java.util.HashMap<>();

    /**
     * A fixed chat template for a model whose own one breaks YakkBot (null for most): Gemma 2's refuses a
     * system prompt and any tool step, and a ChatML template without tools (SmolLM2) cannot call one.
     * Read from the model file itself, so a model added by hand gets it too.
     */
    File templateFor(File model) {
        String key = model.getAbsolutePath() + "|" + model.length() + "|" + model.lastModified();
        String name = templateChoice.get(key);
        if (name == null) {
            name = "";
            try {
                String t = Gguf.string(model, "tokenizer.chat_template");
                if (t != null) {
                    if (t.contains("<start_of_turn>") && (t.contains("System role not supported") || t.contains("roles must alternate"))) name = "gemma2-tools.jinja";
                    else if (t.contains("<|im_start|>") && !t.contains("tool")) name = "chatml-tools.jinja";
                }
            } catch (Exception ignored) { }
            templateChoice.put(key, name);
        }
        if (name.isEmpty()) return null;
        File out = new File(new File(ctx.getFilesDir(), "templates"), name);
        try {
            out.getParentFile().mkdirs();
            try (InputStream in = ctx.getAssets().open("templates/" + name); java.io.FileOutputStream o = new java.io.FileOutputStream(out)) {
                byte[] buf = new byte[8192];
                for (int n; (n = in.read(buf)) > 0; ) o.write(buf, 0, n);
            }
            return out;
        } catch (IOException e) { return null; }
    }

    /** Why the GPU was not used for the model now running, when it was asked for (empty otherwise). */
    static String gpuError() { return gpuError; }

    void stop() {
        synchronized (LOCK) {
            if (process != null) process.destroy();
            process = null;
            runningFile = "";
            state = "stopped";
        }
    }

    private boolean healthy() {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/health").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(2000);
            boolean ok = c.getResponseCode() == 200;
            c.disconnect();
            return ok;
        } catch (Exception e) { return false; }
    }

    String logTail(int n) {
        try (RandomAccessFile f = new RandomAccessFile(log, "r")) {
            long start = Math.max(0, f.length() - n);
            f.seek(start);
            byte[] b = new byte[(int) (f.length() - start)];
            f.readFully(b);
            return new String(b, StandardCharsets.UTF_8);
        } catch (IOException e) { return ""; }
    }
}
