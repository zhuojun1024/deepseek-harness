package com.dsh.webview;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.ConnectivityManager.NetworkCallback;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.Manifest;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Keeps one DSH operator event stream open while the app is in the background.
 *
 * <p>The stream is a separate API operator minted with {@code /connect?interactions=answer}; the
 * browser cookie belongs to the WebView peer and cannot own a second mux socket. The operator is
 * answering because DSH refuses passive {@code $events} subscriptions, but this service never
 * answers: approval and user-question waterfalls only produce notifications, and the decision
 * itself stays with the browser UI. A session becoming idle after this service observed it running
 * posts one notification, and only when no Activity window has focus.
 *
 * <p>The stream tracks the default network so it does not wake the radio on cellular: Wi-Fi keeps
 * the stream open with a 60-second ping and a 60-second reconnect cap; the cellular and no-network
 * postures lengthen the ping to 120 seconds and the cap to five minutes, and a cellular-to-Wi-Fi
 * switch with no open stream reconnects at once.
 */
public final class SessionMonitorService extends Service {
    private static final String TAG = "DshMonitor";
    static final String ACTION_STOP = "com.dsh.webview.action.STOP_MONITOR";

    private static final String MONITOR_CHANNEL = "dsh_monitor";
    private static final String COMPLETE_CHANNEL = "dsh_complete_v2";
    private static final String LOGIN_CHANNEL = "dsh_login_v2";
    private static final String ATTENTION_CHANNEL = "dsh_attention_v1";
    private static final String LEGACY_COMPLETE_CHANNEL = "dsh_complete";
    private static final String LEGACY_LOGIN_CHANNEL = "dsh_login";
    private static final int MONITOR_NOTIFICATION_ID = 0x1001;
    private static final int LOGIN_NOTIFICATION_ID = 0x1002;
    /** Attention notifications replace each other per Session and request kind. */
    private static final int APPROVAL_NOTIFICATION_BASE = 0x4000;
    private static final int QUESTION_NOTIFICATION_BASE = 0x5000;
    private static final long RECONNECT_MIN_MS = 2_000;
    private static final long RECONNECT_MAX_MS = 60_000;
    /** Cellular and no-network reconnect cap: long enough to idle the radio, short enough to
     *  still notify when a session finishes while the user is away. */
    private static final long RECONNECT_MAX_CELLULAR_MS = 5 * RECONNECT_MAX_MS;
    private static final long PING_WIFI_SECONDS = 60;
    private static final long PING_CELLULAR_SECONDS = 120;
    private static final int NET_WIFI = 1;
    private static final int NET_CELLULAR = 2;
    private static final int NET_NONE = 0;
    private static final String OPEN_EVENTS =
            "{\"type\":\"open\",\"streamId\":\"events\",\"endpoint\":\"$events\",\"payload\":{\"args\":{}}}";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Set<String> runningSessions = Collections.synchronizedSet(new HashSet<>());
    private final Map<String, String> sessionTitles = new ConcurrentHashMap<>();
    private final Set<String> titleLookups = ConcurrentHashMap.newKeySet();
    private final ExecutorService titleExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "dsh-monitor-titles");
        thread.setDaemon(true);
        return thread;
    });
    private final AtomicInteger generation = new AtomicInteger();
    private final AtomicBoolean connecting = new AtomicBoolean();
    private final Runnable reconnect = this::connect;

    /**
     * Attention notifications currently showing: waterfall event id to its notification id. A
     * settled request arrives as a cancel frame, which dismisses the notification it produced.
     */
    private static final Map<String, Integer> attentionByEvent = new ConcurrentHashMap<>();
    /** Notification id to the newest event id it shows, so an older cancel cannot dismiss it. */
    private static final Map<Integer, String> attentionLatest = new ConcurrentHashMap<>();

    private ConnectivityManager connectivity;
    private OkHttpClient wifiHttp;
    private OkHttpClient cellularHttp;
    private NetworkCallback networkCallback;
    private volatile int netKind = NET_WIFI;
    private volatile WebSocket socket;
    private volatile String apiCookie;
    private volatile boolean stopped;
    private long reconnectDelay = RECONNECT_MIN_MS;

    /** Starts the monitor from the foreground login flow. */
    static void start(Context context) {
        try {
            context.startForegroundService(new Intent(context, SessionMonitorService.class));
        } catch (RuntimeException e) {
            Log.w(TAG, "Unable to start the session monitor", e);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels();
        wifiHttp = newStreamClient(PING_WIFI_SECONDS);
        cellularHttp = newStreamClient(PING_CELLULAR_SECONDS);
        connectivity = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        netKind = networkKind(ConnectivityManager.getProcessDefaultNetwork());
        networkCallback = new NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                onNetworkKind(networkKind(network));
            }

            @Override
            public void onLost(Network network) {
                onNetworkKind(NET_NONE);
            }
        };
        connectivity.registerDefaultNetworkCallback(networkCallback);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            startForegroundCompat(buildMonitorNotification());
        } catch (RuntimeException e) {
            Log.e(TAG, "Unable to promote the monitor to a foreground service", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        connect();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopped = true;
        generation.incrementAndGet();
        main.removeCallbacks(reconnect);
        titleExecutor.shutdownNow();
        titleLookups.clear();
        sessionTitles.clear();
        apiCookie = null;
        WebSocket current = socket;
        socket = null;
        if (current != null) current.close(1000, "service stopped");
        if (networkCallback != null && connectivity != null) {
            connectivity.unregisterNetworkCallback(networkCallback);
        }
        shutdownClient(wifiHttp);
        shutdownClient(cellularHttp);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void connect() {
        if (stopped || socket != null || !connecting.compareAndSet(false, true)) return;
        final int gen = generation.incrementAndGet();
        main.removeCallbacks(reconnect);
        new Thread(() -> {
            try {
                TokenStore store = new TokenStore(this);
                String host = store.getHost();
                String token = store.getToken();
                if (host == null || host.isEmpty() || token == null || token.isEmpty()) {
                    Log.w(TAG, "No saved DSH credentials");
                    stopSelf();
                    return;
                }
                String cookie = apiCookie;
                if (cookie == null) {
                    cookie = mintApiCookie(host, token);
                    apiCookie = cookie;
                }
                Request request = new Request.Builder()
                        .url(webSocketUrl(host))
                        .header("Cookie", cookie)
                        .header("Origin", originOf(host))
                        .build();
                Listener listener = new Listener(gen, cookie);
                WebSocket ws = clientFor(netKind).newWebSocket(request, listener);
                synchronized (this) {
                    if (stopped || gen != generation.get()) {
                        ws.close(1000, "superseded");
                        return;
                    }
                    socket = ws;
                }
                // A failed upgrade may report before this thread stored the socket. Without this
                // clear, connect() would see a dead socket and never schedule another attempt.
                if (listener.isDone()) {
                    synchronized (this) {
                        if (socket == ws) socket = null;
                    }
                }
            } catch (AuthException e) {
                Log.w(TAG, "DSH rejected the saved token; prompting for a new one");
                notifyLoginExpired();
                stopSelf();
            } catch (IOException | RuntimeException e) {
                if (BuildConfig.DEBUG) {
                    Log.w(TAG, "Unable to connect the session monitor", e);
                } else {
                    Log.w(TAG, "Unable to connect the session monitor: " + e.getClass().getSimpleName());
                }
                scheduleReconnect(gen);
            } finally {
                connecting.set(false);
            }
        }, "dsh-monitor-connect").start();
    }

    private void scheduleReconnect(int gen) {
        if (stopped || gen != generation.get()) return;
        main.removeCallbacks(reconnect);
        long max = netKind == NET_WIFI ? RECONNECT_MAX_MS : RECONNECT_MAX_CELLULAR_MS;
        long delay = Math.min(reconnectDelay, max);
        reconnectDelay = Math.min(delay * 2, max);
        main.postDelayed(reconnect, delay);
    }

    /** Builds the WebSocket client for a stream posture. */
    private static OkHttpClient newStreamClient(long pingSeconds) {
        return new OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .pingInterval(pingSeconds, TimeUnit.SECONDS)
                .build();
    }

    private OkHttpClient clientFor(int kind) {
        return kind == NET_WIFI ? wifiHttp : cellularHttp;
    }

    private static void shutdownClient(OkHttpClient client) {
        if (client == null) return;
        client.dispatcher().executorService().shutdown();
        client.connectionPool().evictAll();
    }

    /** Classifies a network by its transport for stream throttling. */
    private int networkKind(Network network) {
        NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
        if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return NET_WIFI;
        if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return NET_CELLULAR;
        return NET_NONE;
    }

    /**
     * Reacts to a default-network change on the main looper. Wi-Fi restores the stream at once
     * when it is not open; cellular or no-network drops the open stream so the pending reconnect
     * applies the longer cap.
     */
    private void onNetworkKind(int kind) {
        if (stopped || kind == netKind) return;
        Log.i(TAG, "Default network is now " + netName(kind));
        netKind = kind;
        if (kind == NET_WIFI) {
            if (socket != null) return;
            reconnectDelay = RECONNECT_MIN_MS;
            connect();
            return;
        }
        WebSocket current = socket;
        if (current != null) current.close(1000, "network changed");
    }

    private static String netName(int kind) {
        if (kind == NET_WIFI) return "Wi-Fi";
        if (kind == NET_CELLULAR) return "cellular";
        return "none";
    }

    /**
     * Reads one HTTP RPC response with the operator cookie.
     *
     * @param host normalized HTTPS base URL
     * @param cookie API operator cookie
     * @param endpoint DSH RPC endpoint, such as {@code session/list}
     * @param body JSON request body
     * @return parsed JSON response
     * @throws IOException when the request fails or is rejected
     */
    private static JSONObject postRpc(String host, String cookie, String endpoint, String body)
            throws IOException {
        return postRpc(host, cookie, endpoint, body, 10_000);
    }

    private static JSONObject postRpc(
            String host, String cookie, String endpoint, String body, int readTimeoutMs)
            throws IOException {
        URL url = new URL(host + "api/" + endpoint);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(Math.min(10_000, readTimeoutMs));
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Cookie", cookie);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            if (code == 401) throw new AuthException("operator cookie was rejected");
            if (code != 200) throw new IOException("HTTP " + code + " from " + endpoint);
            try {
                return new JSONObject(readAll(conn.getInputStream()));
            } catch (JSONException e) {
                throw new IOException("Invalid JSON from " + endpoint, e);
            }
        } finally {
            conn.disconnect();
        }
    }

    /**
     * Seeds the running set before the event stream starts, so a session already running when the
     * service launches still notifies when it becomes idle.
     */
    private void seedRunningSessions(String cookie) {
        try {
            String host = new TokenStore(this).getHost();
            if (host == null || host.isEmpty()) return;
            String body = "{\"type\":\"client-request\",\"rpcId\":\"" + UUID.randomUUID()
                    + "\",\"method\":\"session/list\",\"payload\":{\"args\":{\"_request\":{}}}}";
            JSONObject response = postRpc(host, cookie, "session/list", body);
            JSONObject result = response.optJSONObject("result");
            if (result == null || !result.optBoolean("ok")) return;
            JSONObject value = result.optJSONObject("value");
            JSONArray items = value == null ? null : value.optJSONArray("items");
            if (items == null) return;
            runningSessions.clear();
            sessionTitles.clear();
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null) continue;
                rememberTitle(item);
                if (!item.optBoolean("running")) continue;
                String id = item.optString("sessionId", "");
                if (!id.isEmpty()) runningSessions.add(id);
            }
        } catch (AuthException e) {
            apiCookie = null;
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "Unable to seed running sessions", e);
        }
    }

    private void handleFrame(String text) {
        if (stopped) return;
        try {
            JSONObject frame = new JSONObject(text);
            if (!"item".equals(frame.optString("type"))) return;
            JSONObject item = frame.optJSONObject("value");
            if (item == null) return;
            String kind = item.optString("type");
            if ("cancel".equals(kind)) {
                dismissAttention(item.optString("eventId", ""));
                return;
            }
            if ("waterfall".equals(kind)) {
                handleAttentionRequest(item);
                return;
            }
            if (!"emit".equals(kind)) return;
            String event = item.optString("event");
            JSONArray args = item.optJSONArray("args");
            if (args == null) return;
            if ("api-session/added".equals(event)) {
                JSONObject summary = args.optJSONObject(0);
                if (summary != null) rememberTitle(summary);
                return;
            }
            if (!"api-session/status".equals(event) || args.length() < 2) return;
            String sessionId = args.optString(0, "");
            if (sessionId.isEmpty()) return;
            if (args.optBoolean(1, false)) {
                runningSessions.add(sessionId);
                ensureSessionTitle(sessionId);
                return;
            }
            if (runningSessions.remove(sessionId) && !AppVisibility.isForeground()) {
                notifySessionComplete(sessionId);
            }
        } catch (Exception e) {
            Log.w(TAG, "Ignoring a malformed event frame", e);
        }
    }

    /**
     * Posts one attention notification for a pending approval or question.
     *
     * <p>The Host forwards both requests to every answering client, so this service sees them
     * without answering; the foreground WebView keeps that job. The request object has already
     * lost its Agent and cancellation signal, and {@code agentId} is the Session id.
     */
    private void handleAttentionRequest(JSONObject frame) {
        String event = frame.optString("event", "");
        String eventId = frame.optString("eventId", "");
        String sessionId = frame.optString("agentId", "");
        JSONObject request = frame.optJSONObject("request");
        if (eventId.isEmpty() || sessionId.isEmpty() || request == null) return;
        int base;
        String text;
        String detail;
        if ("approval/request".equals(event)) {
            base = APPROVAL_NOTIFICATION_BASE;
            String tool = request.optString("toolName", "").trim();
            text = tool.isEmpty()
                    ? getString(R.string.notification_attention_approval)
                    : getString(R.string.notification_attention_approval_tool, tool);
            detail = approvalReason(request);
        } else if ("user-questions/request".equals(event)) {
            base = QUESTION_NOTIFICATION_BASE;
            JSONObject first = firstQuestion(request);
            if (first == null) return;
            text = first.optString("question", "").trim();
            if (text.isEmpty()) text = first.optString("header", "").trim();
            if (text.isEmpty()) text = getString(R.string.notification_attention_question);
            detail = first.optString("detail", "").trim();
        } else {
            return;
        }
        notifyAttention(sessionId, eventId, base, text, detail);
    }

    private static JSONObject firstQuestion(JSONObject request) {
        JSONArray questions = request.optJSONArray("questions");
        if (questions == null || questions.length() == 0) return null;
        return questions.optJSONObject(0);
    }

    /** The asker's localized reason, falling back to the plain one and then to empty. */
    private static String approvalReason(JSONObject request) {
        JSONObject display = request.optJSONObject("displayReason");
        if (display != null) {
            for (String locale : new String[]{"zh", "en"}) {
                String localized = display.optString(locale, "").trim();
                if (!localized.isEmpty()) return localized;
            }
        }
        return request.optString("reason", "").trim();
    }

    @SuppressLint("InlinedApi")
    private void notifyAttention(String sessionId, String eventId, int base, String text, String detail) {
        if (stopped || !canNotify() || AppVisibility.isForeground()) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        String cached = sessionTitles.get(sessionId);
        String title = cached == null || cached.trim().isEmpty()
                ? getString(R.string.notification_attention_title) : cached.trim();
        Notification.Builder builder = new Notification.Builder(this, ATTENTION_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_dsh)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(openSessionIntent(sessionId))
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setWhen(System.currentTimeMillis());
        if (!detail.isEmpty()) builder.setStyle(new Notification.BigTextStyle().bigText(detail));
        int id = base + (sessionId.hashCode() & 0x0FFF);
        try {
            manager.notify(id, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "Notification permission is not granted", e);
            return;
        }
        attentionByEvent.put(eventId, id);
        attentionLatest.put(id, eventId);
    }

    /**
     * Dismisses the notification whose request settled elsewhere. A newer request sharing the
     * notification keeps it, so the newest pending ask stays visible.
     */
    private void dismissAttention(String eventId) {
        if (eventId.isEmpty()) return;
        Integer id = attentionByEvent.remove(eventId);
        if (id == null) return;
        if (!attentionLatest.remove(id, eventId)) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(id);
    }

    /** Clears every attention notification when the app returns to the foreground. */
    static void dismissAttentionNotifications(Context context) {
        Integer[] showing = attentionLatest.keySet().toArray(new Integer[0]);
        if (showing.length == 0) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (Integer id : showing) {
            attentionLatest.remove(id);
            if (manager != null) manager.cancel(id);
        }
        attentionByEvent.clear();
    }

    /**
     * Reads the durable title from a session-list row or an added summary. The title is a session
     * projection; list rows carry it under {@code projections.values} rather than at the top level.
     */
    private void rememberTitle(JSONObject summary) {
        String sessionId = stringField(summary, "sessionId");
        String title = titleOf(summary);
        if (!sessionId.isEmpty() && !title.isEmpty()) sessionTitles.put(sessionId, title);
    }

    private static String titleOf(JSONObject summary) {
        String direct = stringField(summary, "title");
        if (!direct.isEmpty()) return direct;
        JSONObject projections = summary.optJSONObject("projections");
        JSONObject values = projections == null ? null : projections.optJSONObject("values");
        return values == null ? "" : stringField(values, "title");
    }

    private static String stringField(JSONObject object, String key) {
        Object value = object.opt(key);
        return value instanceof String ? ((String) value).trim() : "";
    }

    private void ensureSessionTitle(String sessionId) {
        if (stopped || sessionTitles.containsKey(sessionId) || !titleLookups.add(sessionId)) return;
        String cookie = apiCookie;
        if (cookie == null) {
            titleLookups.remove(sessionId);
            return;
        }
        try {
            titleExecutor.execute(() -> {
                try {
                    fetchSessionTitle(sessionId, cookie);
                } finally {
                    titleLookups.remove(sessionId);
                }
            });
        } catch (RejectedExecutionException e) {
            titleLookups.remove(sessionId);
        }
    }

    /**
     * Refreshes all cached titles through the same list endpoint the monitor already uses. The
     * short timeout keeps a slow server from delaying a completion alert; callers fall back to the
     * cached title or the generic notification title.
     */
    private String fetchSessionTitle(String sessionId, String cookie) {
        String cached = sessionTitles.get(sessionId);
        String host;
        try {
            host = new TokenStore(this).getHost();
        } catch (RuntimeException e) {
            return cached;
        }
        if (host == null || host.isEmpty()) return cached;
        String body = "{\"type\":\"client-request\",\"rpcId\":\"" + UUID.randomUUID()
                + "\",\"method\":\"session/list\",\"payload\":{\"args\":{\"_request\":{}}}}";
        try {
            JSONObject response = postRpc(host, cookie, "session/list", body, 2_500);
            JSONObject result = response.optJSONObject("result");
            if (result == null || !result.optBoolean("ok")) return cached;
            JSONObject value = result.optJSONObject("value");
            JSONArray items = value == null ? null : value.optJSONArray("items");
            if (items == null) return cached;
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item != null) rememberTitle(item);
            }
        } catch (AuthException e) {
            apiCookie = null;
            Log.w(TAG, "Operator cookie was rejected while reading a session title");
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "Unable to read a session title", e);
        }
        String title = sessionTitles.get(sessionId);
        return title == null || title.isEmpty() ? cached : title;
    }

    @SuppressLint("InlinedApi")
    private boolean canNotify() {
        return Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressLint("InlinedApi")
    private void notifySessionComplete(String sessionId) {
        if (!canNotify()) return;
        String cached = sessionTitles.get(sessionId);
        if (cached != null && !cached.isEmpty()) {
            postCompletionNotification(sessionId, cached);
            return;
        }
        String cookie = apiCookie;
        if (cookie == null) {
            postCompletionNotification(sessionId, null);
            return;
        }
        try {
            titleExecutor.execute(() -> {
                String title = fetchSessionTitle(sessionId, cookie);
                if (!stopped) main.post(() -> postCompletionNotification(sessionId, title));
            });
        } catch (RejectedExecutionException e) {
            postCompletionNotification(sessionId, null);
        }
    }

    @SuppressLint("InlinedApi")
    private void postCompletionNotification(String sessionId, String title) {
        if (stopped || !canNotify() || AppVisibility.isForeground()) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        String contentTitle = title == null ? "" : title.trim();
        if (contentTitle.isEmpty()) contentTitle = getString(R.string.notification_complete_title);
        PendingIntent content = openSessionIntent(sessionId);
        Notification notification = new Notification.Builder(this, COMPLETE_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_dsh)
                .setContentTitle(contentTitle)
                .setContentText(getString(R.string.notification_complete_text))
                .setContentIntent(content)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setWhen(System.currentTimeMillis())
                .build();
        int id = 0x2000 + (sessionId.hashCode() & 0x0FFF);
        try {
            manager.notify(id, notification);
        } catch (SecurityException e) {
            Log.w(TAG, "Notification permission is not granted", e);
        }
    }

    private void notifyLoginExpired() {
        if (!canNotify()) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Intent open = new Intent(this, MainActivity.class)
                .putExtra(MainActivity.EXTRA_FORCE_LOGIN, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(
                this, 2, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, LOGIN_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_dsh)
                .setContentTitle(getString(R.string.notification_login_title))
                .setContentText(getString(R.string.notification_login_text))
                .setContentIntent(content)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_ERROR)
                .build();
        try {
            manager.notify(LOGIN_NOTIFICATION_ID, notification);
        } catch (SecurityException e) {
            Log.w(TAG, "Notification permission is not granted", e);
        }
    }

    private void createChannels() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel monitor = new NotificationChannel(
                MONITOR_CHANNEL,
                getString(R.string.notification_channel_monitor),
                NotificationManager.IMPORTANCE_LOW);
        monitor.setDescription(getString(R.string.notification_channel_monitor_desc));
        monitor.setShowBadge(false);
        NotificationChannel complete = new NotificationChannel(
                COMPLETE_CHANNEL,
                getString(R.string.notification_channel_complete),
                NotificationManager.IMPORTANCE_HIGH);
        complete.setDescription(getString(R.string.notification_channel_complete_desc));
        configureAlertChannel(complete);
        NotificationChannel login = new NotificationChannel(
                LOGIN_CHANNEL,
                getString(R.string.notification_channel_login),
                NotificationManager.IMPORTANCE_HIGH);
        login.setDescription(getString(R.string.notification_channel_login_desc));
        configureAlertChannel(login);
        NotificationChannel attention = new NotificationChannel(
                ATTENTION_CHANNEL,
                getString(R.string.notification_channel_attention),
                NotificationManager.IMPORTANCE_HIGH);
        attention.setDescription(getString(R.string.notification_channel_attention_desc));
        configureAlertChannel(attention);
        manager.createNotificationChannel(monitor);
        manager.createNotificationChannel(complete);
        manager.createNotificationChannel(login);
        manager.createNotificationChannel(attention);
        // Channels are immutable after creation. Replace the silent 0.2.0 channels so an
        // upgrade cannot keep their old sound/vibration settings.
        manager.deleteNotificationChannel(LEGACY_COMPLETE_CHANNEL);
        manager.deleteNotificationChannel(LEGACY_LOGIN_CHANNEL);
    }

    private void configureAlertChannel(NotificationChannel channel) {
        channel.setShowBadge(true);
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[]{0, 300, 200, 300});
        Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        if (sound == null) sound = Settings.System.DEFAULT_NOTIFICATION_URI;
        AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
        if (sound != null) channel.setSound(sound, attributes);
    }

    private Notification buildMonitorNotification() {
        Intent stop = new Intent(this, SessionMonitorService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
                this, 1, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Action stopAction = new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_stat_dsh),
                getString(R.string.notification_monitor_stop),
                stopPending).build();
        Notification.Builder builder = new Notification.Builder(this, MONITOR_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_dsh)
                .setContentTitle(getString(R.string.notification_monitor_title))
                .setContentText(getString(R.string.notification_monitor_text))
                .setContentIntent(openAppIntent())
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setShowWhen(false)
                .addAction(stopAction);
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private PendingIntent openAppIntent() {
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent openSessionIntent(String sessionId) {
        Intent open = new Intent(this, MainActivity.class)
                .setData(Uri.parse("dsh-session://" + Uri.encode(sessionId)))
                .putExtra(MainActivity.EXTRA_SESSION_ID, sessionId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int requestCode = 0x3000 + (sessionId.hashCode() & 0x0FFF);
        return PendingIntent.getActivity(
                this, requestCode, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(
                    MONITOR_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(MONITOR_NOTIFICATION_ID, notification);
        }
    }

    private static String mintApiCookie(String host, String token) throws IOException {
        URL url = new URL(UrlTools.buildConnectUrl(host, token));
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept-Encoding", "identity");
            int code = conn.getResponseCode();
            if (code == 401 || code == 403) throw new AuthException("token was rejected");
            if (code != 302 && code != 303) throw new IOException("connect returned HTTP " + code);
            String cookies = null;
            for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
                if (entry.getKey() == null || !entry.getKey().equalsIgnoreCase("Set-Cookie")) continue;
                for (String value : entry.getValue()) {
                    if (value == null) continue;
                    String pair = value.split(";", 2)[0].trim();
                    if (!pair.contains("=")) continue;
                    cookies = cookies == null ? pair : cookies + "; " + pair;
                }
            }
            if (cookies == null || cookies.isEmpty()) {
                throw new IOException("connect did not set an operator cookie");
            }
            return cookies;
        } finally {
            conn.disconnect();
        }
    }

    private static String webSocketUrl(String host) {
        String base = host.endsWith("/") ? host : host + "/";
        if (!base.startsWith("https://")) throw new IllegalArgumentException("HTTPS is required");
        return "wss://" + base.substring("https://".length()) + "api/remote.mux";
    }

    private static String originOf(String host) {
        try {
            URL url = new URL(host);
            return url.getProtocol() + "://" + url.getAuthority();
        } catch (IOException e) {
            throw new IllegalArgumentException("Invalid DSH URL", e);
        }
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int count;
        while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private final class Listener extends WebSocketListener {
        private final int gen;
        private final String cookie;
        private volatile boolean done;
        private boolean opened;

        Listener(int gen, String cookie) {
            this.gen = gen;
            this.cookie = cookie;
        }

        boolean isDone() {
            return done;
        }

        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            if (stopped || gen != generation.get()) {
                done = true;
                webSocket.close(1000, "superseded");
                return;
            }
            opened = true;
            reconnectDelay = RECONNECT_MIN_MS;
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.cancel(LOGIN_NOTIFICATION_ID);
            Log.i(TAG, "Session event stream connected");
            new Thread(() -> {
                seedRunningSessions(cookie);
                if (!stopped && gen == generation.get()) webSocket.send(OPEN_EVENTS);
            }, "dsh-monitor-seed").start();
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            handleFrame(text);
        }

        @Override
        public void onMessage(WebSocket webSocket, ByteString bytes) {
            handleFrame(bytes.utf8());
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable failure, Response response) {
            done = true;
            int code = response == null ? 0 : response.code();
            Log.w(TAG, "Session event stream failed" + (code == 0 ? "" : " (HTTP " + code + ")"), failure);
            synchronized (SessionMonitorService.this) {
                if (socket == webSocket) socket = null;
            }
            if (stopped || gen != generation.get()) return;
            if (opened || (code >= 400 && code < 500)) apiCookie = null;
            scheduleReconnect(gen);
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            done = true;
            synchronized (SessionMonitorService.this) {
                if (socket == webSocket) socket = null;
            }
            if (stopped || gen != generation.get()) return;
            apiCookie = null;
            scheduleReconnect(gen);
        }
    }

    /** Marks a rejected operator exchange separately from transport failures. */
    private static final class AuthException extends IOException {
        AuthException(String message) {
            super(message);
        }
    }
}
