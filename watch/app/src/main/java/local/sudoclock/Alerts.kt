package local.sudoclock

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import androidx.compose.ui.graphics.toArgb
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

private const val CH_ASK = "ask"
private const val CH_DONE = "done"
private const val CH_LIVE = "live"
private const val LIVE_ID = 1
const val EXTRA_REQUEST = "request"
const val EXTRA_SESSION = "session"
private const val EXTRA_TEXT = "text"
private const val RETRY = "retry"

object Alerts {
    @Volatile var appVisible = false
    private val shown = mutableSetOf<String>()

    fun createChannels(c: Context) {
        c.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
            NotificationChannel(CH_ASK, c.getString(R.string.channel_ask), NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(CH_DONE, c.getString(R.string.channel_done), NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(CH_LIVE, c.getString(R.string.channel_live), NotificationManager.IMPORTANCE_LOW),
        ))
    }

    /** Called after each state from the computer: post what is new, clear what was handled elsewhere. */
    @Synchronized
    fun update(c: Context, requests: List<Request>, events: List<Event>) {
        val nm = NotificationManagerCompat.from(c)
        val live = requests.mapTo(mutableSetOf()) { it.id }
        shown.filter { it !in live }.forEach { nm.cancel(it, 0); shown.remove(it) }
        for (r in requests) if (r.notify && shown.add(r.id)) {
            if (watching(c)) buzz(c) else post(c, r.id, request(c, r))
        }
        for (e in events) if (!watching(c)) post(c, "done-${e.sessionId}", finished(c, e))
    }

    /** The app may still be in front with the screen off: that is not someone looking. */
    private fun watching(c: Context) = appVisible && c.getSystemService(PowerManager::class.java).isInteractive

    fun post(c: Context, tag: String, n: android.app.Notification) {
        if (ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED ||
            android.os.Build.VERSION.SDK_INT < 33) NotificationManagerCompat.from(c).notify(tag, 0, n)
    }

    private fun buzz(c: Context) =
        c.getSystemService(Vibrator::class.java).vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK))

    fun open(c: Context, extra: String? = null, id: String = ""): PendingIntent = PendingIntent.getActivity(
        c, 0,
        Intent(c, MainActivity::class.java).setData(Uri.parse("cw:open/$extra/$id"))
            .apply { if (extra != null) putExtra(extra, id) }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun action(c: Context, what: String, id: String, mutable: Boolean = false, extra: String = "") = PendingIntent.getBroadcast(
        c, 0,
        Intent(c, ActionReceiver::class.java).setAction(what).setData(Uri.parse("cw:$what/$id/${Uri.encode(extra)}")).putExtra(EXTRA_TEXT, extra),
        (if (mutable) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE) or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Wakes the watch after [ms] to try the computer again; null cancels. It replaces the previous one. */
    fun retryIn(c: Context, ms: Long?) {
        val alarms = c.getSystemService(AlarmManager::class.java)
        val retry = action(c, RETRY, "")
        if (ms == null) alarms.cancel(retry)
        else alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + ms, retry)
    }

    private fun request(c: Context, r: Request): android.app.Notification {
        val b = NotificationCompat.Builder(c, CH_ASK)
            .setSmallIcon(R.drawable.ic_prompt).setColor(Look.theme.value.colors.primary.toArgb())
            .setContentTitle(Bridge.state.value.label(r.agent, r.project)).setContentText(r.summary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(listOf(r.summary, r.detail).filter { it.isNotBlank() }.joinToString("\n\n")))
            .setContentIntent(open(c, EXTRA_REQUEST, r.id)).setFullScreenIntent(open(c, EXTRA_REQUEST, r.id), true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
        val single = r.questions.singleOrNull()?.takeIf { !it.multi && it.options.size <= 4 }
        when {
            single != null -> single.options.forEach {
                b.addAction(R.drawable.ic_check, it.label, action(c, "choose", r.id, extra = it.label))
            }
            r.questions.isEmpty() -> {
                // Risky actions are approved only in the app, where the whole command and a second step are shown.
                if (r.risky) b.addAction(R.drawable.ic_prompt, c.getString(R.string.open), open(c, EXTRA_REQUEST, r.id))
                else b.addAction(R.drawable.ic_check, c.getString(R.string.allow), action(c, "allow", r.id))
                b.addAction(R.drawable.ic_close, c.getString(R.string.deny), action(c, "deny", r.id))
            }
        }
        return b.build()
    }

    private fun finished(c: Context, e: Event) = NotificationCompat.Builder(c, CH_DONE)
        .setSmallIcon(R.drawable.ic_prompt).setColor(Look.theme.value.colors.primary.toArgb())
        .setContentTitle(c.getString(if (e.type == "error") R.string.event_error else R.string.event_done, Bridge.state.value.label(e.agent, e.project)))
        .setContentText(e.text).setStyle(NotificationCompat.BigTextStyle().bigText(e.text))
        .setContentIntent(open(c, EXTRA_SESSION, e.sessionId)).setFullScreenIntent(open(c, EXTRA_SESSION, e.sessionId), true).setAutoCancel(true)
        .apply {
            if (e.agent == CLAUDE) addAction(NotificationCompat.Action.Builder(R.drawable.ic_mic, c.getString(R.string.reply), action(c, "reply", e.sessionId, mutable = true))
                .addRemoteInput(RemoteInput.Builder(EXTRA_TEXT).setLabel(c.getString(R.string.reply_hint)).build()).build())
        }
        .build()

    fun failed(c: Context, text: String) = NotificationCompat.Builder(c, CH_ASK)
        .setSmallIcon(R.drawable.ic_prompt).setContentTitle(c.getString(R.string.not_sent)).setContentText(text)
        .setContentIntent(open(c)).setAutoCancel(true).build()
}

/** Buttons and replies on notifications. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        Bridge.init(c)
        if (intent.action == RETRY) return Bridge.retry()
        val id = intent.data?.schemeSpecificPart?.split("/")?.getOrNull(1) ?: return
        val typed = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(EXTRA_TEXT)?.toString()
        val extra = intent.getStringExtra(EXTRA_TEXT).orEmpty()
        val tag = if (intent.action == "reply") "done-$id" else id
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                when (intent.action) {
                    "allow" -> Bridge.answer(id, true)
                    "deny" -> Bridge.answer(id, false)
                    "choose" -> {
                        val q = Bridge.state.value.requests.find { it.id == id }?.questions?.firstOrNull()
                            ?: throw BridgeError(410, c.getString(R.string.already_handled))
                        Bridge.answer(id, true, answers = mapOf(q.question to extra))
                    }
                    "reply" -> if (!typed.isNullOrBlank()) Bridge.prompt(id, typed)
                }
                NotificationManagerCompat.from(c).cancel(tag, 0)
            } catch (e: Exception) {
                NotificationManagerCompat.from(c).cancel(tag, 0)
                Alerts.post(c, "failed", Alerts.failed(c, e.message ?: c.getString(R.string.network_error)))
            } finally {
                pending.finish()
            }
        }
    }
}

/** Keeps the connection open with the app closed, so alerts can arrive without any cloud push. */
class AlertService : Service() {
    private var job: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Bridge.init(this)
        Alerts.createChannels(this)
        ServiceCompat.startForeground(this, LIVE_ID, live(getString(R.string.alerts_on)), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        running.value = true
        Bridge.acquire()
        job = CoroutineScope(Dispatchers.Default).launch {
            var shown = ""
            Bridge.state.collect { s ->
                if (!s.paired) stopSelf()
                val text = summary(s)
                if (text != shown) { shown = text; NotificationManagerCompat.from(this@AlertService).let { if (it.areNotificationsEnabled()) it.notify(LIVE_ID, live(text)) } }
            }
        }
    }

    /** What the agents are doing, in a few words: the session that matters most, then how many others. */
    private fun summary(s: UiState): String {
        val top = s.sessions.minByOrNull { when (it.status) { "waiting" -> 0; "busy" -> 1; else -> 2 } }
        return when {
            !s.connected -> getString(R.string.unreachable)
            top == null -> getString(R.string.no_session)
            else -> getString(when (top.status) { "waiting" -> R.string.live_waiting; "busy" -> R.string.live_busy; else -> R.string.live_ready }, top.project) +
                if (s.sessions.size > 1) " +${s.sessions.size - 1}" else ""
        }
    }

    /** The live entry on the watch face and among the recent apps. */
    private fun live(text: String): android.app.Notification {
        val b = NotificationCompat.Builder(this, CH_LIVE)
            .setSmallIcon(R.drawable.ic_prompt).setContentTitle("Sudo O'Clock").setContentText(text)
            .setContentIntent(Alerts.open(this)).setOngoing(true).setOnlyAlertOnce(true)
        OngoingActivity.Builder(this, LIVE_ID, b).setStaticIcon(R.drawable.ic_prompt).setTouchIntent(Alerts.open(this))
            .setStatus(Status.Builder().addTemplate("#s#").addPart("s", Status.TextPart(text)).build()).build().apply(this)
        return b.build()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onDestroy() {
        job?.cancel()
        Bridge.release()
        running.value = false
        super.onDestroy()
    }

    companion object {
        val running = MutableStateFlow(false)
        fun set(c: Context, on: Boolean) {
            val i = Intent(c, AlertService::class.java)
            if (on) ContextCompat.startForegroundService(c, i) else c.stopService(i)
        }
    }
}
