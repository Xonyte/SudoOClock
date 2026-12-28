package local.claudewatch

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.PowerManager
import androidx.annotation.StringRes
import androidx.core.content.edit
import java.io.IOException
import java.net.Inet4Address
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.resume

const val DEFAULT_PORT = 8787
internal const val CLAUDE = "Claude Code" // what a bridge that does not name the agent is talking about
private const val POLL_MS = 25_000L // how long the computer holds an answer when it has no news...
private const val QUIET_POLL_MS = 240_000L // ...and with the app closed
const val LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"

data class Session(
    val id: String, val agent: String, val project: String, val title: String, val last: String, val activity: String,
    val status: String, val stopping: Boolean, val queued: Int, val reachable: Boolean, val canStop: Boolean,
)
data class Option(val label: String, val description: String)
data class Question(val question: String, val multi: Boolean, val options: List<Option>)
data class Request(
    val id: String, val sessionId: String, val agent: String, val project: String, val tool: String, val summary: String,
    val detail: String, val notify: Boolean, val always: String, val risky: Boolean, val questions: List<Question>,
)
data class Event(val seq: Long, val type: String, val sessionId: String, val agent: String, val project: String, val text: String)
data class Project(val path: String, val name: String)

/** A coding agent on the computer. [state]: on, off, review (its hooks wait for approval there) or missing. */
data class Agent(val id: String, val name: String, val state: String)

/** A computer announcing itself on the network. [id] is the start of its certificate's fingerprint. */
data class Computer(val name: String, val host: String, val port: Int, val id: String = "")

data class UiState(
    val paired: Boolean = false,
    val connected: Boolean = false,
    val host: String = "",
    val error: String = "",
    val fresh: Boolean = true, // never paired since launch: false after unpairing, so it does not ask again by itself
    val agents: List<String> = emptyList(), // names of the connected ones
    val sessions: List<Session> = emptyList(),
    val requests: List<Request> = emptyList(),
) {
    /** The project, preceded by the agent when there is more than one to tell apart. */
    fun label(agent: String, project: String) = if (agents.size > 1) "$agent · $project" else project

    /** The agents to choose from: the connected ones, plus any that still has something open. */
    val choices get() = (agents + sessions.map { it.agent } + requests.map { it.agent }).distinct()
}

class BridgeError(val code: Int, message: String) : IOException(message)

/** Single connection to the computer, shared by the screens and by [AlertService]. */
@SuppressLint("StaticFieldLeak") // application context only
object Bridge {
    private lateinit var context: Context
    private lateinit var prefs: SharedPreferences
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state

    @Volatile var justPaired = false
    @Volatile private var clients = 0
    @Volatile private var token: String? = null // decrypted once, kept only in memory
    private var loop: Job? = null
    private var quiet = false // the loop serves alerts only: the app is closed
    @Volatile private var pauses = 0 // in a row, without reaching the computer
    @Volatile private var polling: HttpsURLConnection? = null
    private val awake by lazy {
        context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "claudewatch:live").apply { setReferenceCounted(false) }
    }
    @Volatile private var wifi: Network? = null
    private var wifiCallback: ConnectivityManager.NetworkCallback? = null

    @Synchronized
    fun init(c: Context) {
        if (::context.isInitialized) return
        context = c.applicationContext
        prefs = context.getSharedPreferences("bridge", Context.MODE_PRIVATE)
        Look.init(context)
        _state.value = UiState(paired = prefs.contains("token"), host = prefs.getString("name", "")!!)
    }

    /** For code outside the screens, which use stringResource. */
    fun text(@StringRes id: Int, vararg args: Any): String = context.getString(id, *args)

    fun canReachLan() = Build.VERSION.SDK_INT < 37 ||
        context.checkSelfPermission(LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED

    // ---------- connection lifecycle ----------
    @Synchronized
    fun acquire() {
        clients++
        refresh()
    }

    @Synchronized
    fun release() {
        clients = (clients - 1).coerceAtLeast(0)
        refresh()
    }

    /** The alarm set by [pollLoop] went off: the computer has been silent for too long, or a pause is over. */
    @Synchronized
    fun retry() = refresh(again = true)

    /** Starts, stops or restarts the loop, to match who is using it. */
    private fun refresh(again: Boolean = false) {
        val closed = !Alerts.appVisible
        if (clients > 0 && loop?.isActive == true && quiet == closed && !again) return
        loop?.cancel()
        polling?.let { old -> scope.launch { old.disconnect() } } // a blocking read does not notice the cancellation
        polling = null
        Alerts.retryIn(context, null)
        quiet = closed
        if (!closed) pauses = 0
        loop = if (clients > 0) scope.launch { pollLoop(closed) } else null
        if (clients == 0) { dropWifi(); awake.release() }
    }

    /**
     * With the app closed ([quiet]) the watch sleeps while it waits: the computer's answer wakes it over Wi-Fi, and it
     * stays awake only for the moment needed to handle it. Timeouts stand still during sleep, so an alarm covers them.
     */
    private suspend fun pollLoop(quiet: Boolean) {
        var failures = 0
        var rev = 0L
        awake.acquire(20_000) // Wi-Fi may have to start
        while (currentCoroutineContext().isActive) {
            if (!prefs.contains("token") || !canReachLan()) { delay(500); continue }
            requestWifi() // before it is needed: with the screen off, Wear OS cuts Wi-Fi that nobody asked for
            try {
                val hold = if (quiet) QUIET_POLL_MS else POLL_MS
                if (quiet) Alerts.retryIn(context, hold + 60_000)
                val json = withContext(Dispatchers.IO) {
                    call("GET", "/state?rev=$rev${if (quiet) "&quiet=1" else ""}", null, hold.toInt() + 15_000) { polling = it }
                }
                awake.acquire(3_000)
                currentCoroutineContext().ensureActive()
                rev = json.getLong("rev")
                failures = 0
                pauses = 0
                apply(json)
            } catch (e: IOException) {
                currentCoroutineContext().ensureActive()
                if (e is BridgeError && e.code == 401) { forget(text(R.string.unpaired_by_computer)); continue }
                rev = 0
                failures++
                awake.acquire(30_000)
                if (quiet && wifi == null) awaitWifi() // it was off, or has just dropped
                val giveUp = quiet && (failures > 3 || wifi == null)
                if (failures > 1 || giveUp) fail(e)
                if (giveUp) pause()
                recover(failures)
            }
        }
    }

    /** Away from home, or the computer is off: Wi-Fi off and sleep, for longer each time. Opening the app ends it at once. */
    private suspend fun pause(): Nothing {
        val me = currentCoroutineContext()
        synchronized(this) { // or it could take the Wi-Fi away from the loop that has just replaced this one
            me.ensureActive()
            Alerts.retryIn(context, (60_000L shl pauses.coerceAtMost(4)).coerceAtMost(10 * 60_000L)) // Android may add up to 75%
            pauses++
            dropWifi()
            awake.release()
        }
        awaitCancellation() // the alarm calls retry()
    }

    private fun fail(e: Exception) = _state.update { it.copy(connected = false, error = e.message ?: text(R.string.network_error)) }

    /** The watch may be on Bluetooth only, or the computer may have a new address. */
    private suspend fun recover(failures: Int) {
        if (failures == 3 || failures % 10 == 0) {
            val pin = prefs.getString("pin", "")!!
            val mine = { c: Computer -> c.id.isNotEmpty() && pin.startsWith(c.id) }
            discover(mine).find(mine)?.let { prefs.edit { putString("host", it.host); putInt("port", it.port) } }
        }
        delay((1000L * failures).coerceAtMost(3_000))
    }

    private fun apply(json: JSONObject) {
        val seq = json.getLong("seq")
        val seen = prefs.getLong("seq", -1)
        val events = json.getJSONArray("events").objects().map {
            Event(it.getLong("seq"), it.getString("type"), it.getString("sessionId"), it.optString("agent", CLAUDE), it.getString("project"), it.getString("text"))
        }
        if (seq != seen) prefs.edit { putLong("seq", seq) }
        val requests = json.getJSONArray("requests").objects().map { r ->
            Request(
                r.getString("id"), r.getString("sessionId"), r.optString("agent", CLAUDE), r.getString("project"), r.getString("tool"),
                r.getString("summary"), r.getString("detail"), r.getBoolean("notify"), r.getString("always"), r.optBoolean("risky", true),
                r.getJSONArray("questions").objects().map { q ->
                    Question(q.getString("question"), q.getBoolean("multi"), q.getJSONArray("options").objects().map { o ->
                        Option(o.getString("label"), o.getString("description"))
                    })
                },
            )
        }
        val sessions = json.getJSONArray("sessions").objects().map {
            Session(
                it.getString("id"), it.optString("agent", CLAUDE), it.getString("project"), it.getString("title"), it.getString("last"),
                it.getString("activity"), it.getString("status"), it.getBoolean("stopping"), it.getInt("queued"),
                it.getBoolean("reachable"), it.optBoolean("canStop", it.optString("agent", CLAUDE) == CLAUDE),
            )
        }
        val agents = json.optJSONArray("agents")?.let { a -> List(a.length()) { a.getString(it) } }.orEmpty()
        _state.value = UiState(true, true, json.getString("host"), agents = agents, sessions = sessions, requests = requests)
        Alerts.update(context, requests, if (seen < 0) emptyList() else events.filter { it.seq > seen })
    }

    // ---------- commands ----------
    suspend fun answer(id: String, allow: Boolean, always: Boolean = false, confirmed: Boolean = false, message: String = "", answers: Map<String, String> = emptyMap()) =
        post("/answer", JSONObject().put("id", id).put("behavior", if (allow) "allow" else "deny")
            .put("always", always).put("confirmed", confirmed).put("message", message).put("answers", JSONObject(answers)))

    suspend fun prompt(sessionId: String, text: String) =
        post("/prompt", JSONObject().put("sessionId", sessionId).put("text", text))

    suspend fun stop(sessionId: String) = post("/stop", JSONObject().put("sessionId", sessionId))

    suspend fun newSession(agent: String, path: String, text: String) =
        post("/new", JSONObject().put("agent", agent).put("path", path).put("text", text), 40_000)

    suspend fun agents(): List<Agent> = withContext(Dispatchers.IO) { call("GET", "/agents", null, 15_000).agents() }

    /** Adds or removes the agent's hooks on the computer. */
    suspend fun setAgent(id: String, on: Boolean): List<Agent> =
        post("/agents", JSONObject().put("id", id).put("on", on), 20_000).agents()

    private fun JSONObject.agents() =
        getJSONArray("agents").objects().map { Agent(it.getString("id"), it.getString("name"), it.getString("state")) }

    suspend fun projects(agent: String): List<Project> = withContext(Dispatchers.IO) {
        call("GET", "/projects?agent=$agent", null, 10_000).getJSONArray("projects").objects()
            .map { Project(it.getString("path"), it.getString("name")) }
    }

    private suspend fun post(path: String, body: JSONObject, timeout: Int = 10_000): JSONObject = withContext(Dispatchers.IO) {
        call("POST", path, body, timeout)
    }

    // ---------- pairing ----------
    /**
     * First contact: accept the computer's certificate once, then only that one is ever trusted.
     * Without a [code] the computer asks its user; [onCheck] gets the number that must match the one shown there.
     */
    suspend fun pair(computer: Computer, code: String?, onCheck: (String) -> Unit) = withContext(Dispatchers.IO) {
        var pin = ""
        val nonce = ByteArray(18).also { SecureRandom().nextBytes(it) }.hex()
        val body = JSONObject().put("name", Build.MODEL).put("nonce", nonce)
        if (code != null) body.put("code", code)
        val seen = { print: String -> pin = print; if (code == null) onCheck(checkNumber(print, nonce)); true }
        val attempt = { exchange(computer.host, computer.port, null, trusting(seen), "POST", "/pair", body, if (code == null) 70_000 else 10_000) }
        val json = try {
            attempt()
        } catch (e: BridgeError) {
            throw e
        } catch (e: IOException) {
            if (pin.isNotEmpty()) throw e // it was reached: asking twice would open a second dialog
            requestWifi()
            awaitWifi()
            attempt()
        }
        prefs.edit {
            putString("host", computer.host); putInt("port", computer.port); putString("pin", pin)
            putString("token", Vault.seal(json.getString("token"))); putString("name", json.getString("host")); remove("seq")
        }
        token = json.getString("token")
        justPaired = true
        _state.value = UiState(paired = true, host = json.getString("host"))
    }

    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).hex()
    private fun checkNumber(pin: String, nonce: String): String {
        val n = "%06d".format(sha256("$pin:$nonce".toByteArray()).take(8).toLong(16) % 1_000_000)
        return "${n.take(3)} ${n.drop(3)}"
    }

    fun forget(reason: String = "") {
        prefs.edit { clear() }
        token = null
        _state.value = UiState(error = reason, fresh = false)
    }

    // ---------- transport ----------
    private fun trusting(accept: (String) -> Boolean): SSLSocketFactory =
        SSLContext.getInstance("TLS").apply { init(null, arrayOf(PinnedTrust(accept)), null) }.socketFactory

    // Connections are reused only between requests that share these very objects: a new handshake each time costs battery.
    private val anyName = HostnameVerifier { _, _ -> true } // identity is the pinned certificate, not a DNS name
    @Volatile private var paired: Pair<String, SSLSocketFactory>? = null
    private fun factory(pin: String) = paired?.takeIf { it.first == pin }?.second ?: trusting { it == pin }.also { paired = pin to it }

    private fun call(method: String, path: String, body: JSONObject?, timeout: Int, onOpen: (HttpsURLConnection) -> Unit = {}): JSONObject {
        val pin = prefs.getString("pin", null) ?: throw BridgeError(0, text(R.string.not_paired))
        val auth = token ?: prefs.getString("token", null)?.let(Vault::open)?.also { token = it }
            ?: throw BridgeError(401, text(R.string.not_paired))
        return exchange(prefs.getString("host", "")!!, prefs.getInt("port", DEFAULT_PORT), auth,
            factory(pin), method, path, body, timeout, onOpen)
    }

    private fun exchange(
        host: String, port: Int, token: String?, trust: SSLSocketFactory,
        method: String, path: String, body: JSONObject?, timeout: Int, onOpen: (HttpsURLConnection) -> Unit = {},
    ): JSONObject {
        val url = URL("https", host, port, path)
        val c = (wifi?.openConnection(url) ?: url.openConnection()) as HttpsURLConnection
        try {
            c.sslSocketFactory = trust
            c.hostnameVerifier = anyName
            c.requestMethod = method
            c.connectTimeout = 6_000
            c.readTimeout = timeout
            c.instanceFollowRedirects = false
            onOpen(c)
            c.setRequestProperty("Accept-Language", text(R.string.language))
            if (token != null) c.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                c.doOutput = true
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = c.responseCode
            val answer = (if (code < 400) c.inputStream else c.errorStream)?.use { it.readBytes().decodeToString() } ?: "{}"
            val json = try { JSONObject(answer) } catch (_: Exception) { throw IOException(text(R.string.bad_response)) }
            if (code >= 400) throw BridgeError(code, json.optString("error", text(R.string.error_code, code)))
            return json // read to the end and not closed: the next request goes over the same connection
        } catch (e: IOException) {
            if (e !is BridgeError) c.disconnect()
            throw e
        }
    }

    @SuppressLint("CustomX509TrustManager") // self-signed certificate, checked against its SHA-256
    private class PinnedTrust(private val accept: (String) -> Boolean) : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException()
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            val print = sha256(chain[0].encoded)
            if (!accept(print)) throw CertificateException(text(R.string.certificate_changed))
        }
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    // ---------- Wi-Fi and discovery ----------
    /** Wear OS turns Wi-Fi off while the phone is connected over Bluetooth: ask for it explicitly. */
    @Synchronized
    private fun requestWifi() {
        if (wifiCallback != null) return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { wifi = network }
            override fun onLost(network: Network) { if (wifi == network) wifi = null }
        }
        wifiCallback = cb
        context.getSystemService(ConnectivityManager::class.java).requestNetwork(
            NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), cb)
    }

    private suspend fun awaitWifi() = withTimeoutOrNull(15_000) { while (wifi == null) delay(200) }

    @Synchronized
    private fun dropWifi() {
        wifiCallback?.let { context.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) }
        wifiCallback = null
        wifi = null
    }

    /** Computers running the bridge on this network. Ends early once [enough] recognises one. */
    suspend fun discover(enough: (Computer) -> Boolean = { false }): List<Computer> {
        requestWifi()
        val nsd = context.getSystemService(NsdManager::class.java) ?: return emptyList()
        val announced = Channel<NsdServiceInfo>(Channel.UNLIMITED)
        val listener = object : NsdManager.DiscoveryListener {
            override fun onServiceFound(info: NsdServiceInfo) { announced.trySend(info) }
            override fun onStartDiscoveryFailed(type: String, errorCode: Int) { announced.close() }
            override fun onStopDiscoveryFailed(type: String, errorCode: Int) {}
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onServiceLost(info: NsdServiceInfo) {}
        }
        val found = linkedMapOf<String, Computer>()
        nsd.discoverServices("_claudewatch._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
        try {
            withTimeoutOrNull(15_000) {
                while (true) {
                    // After the first one, wait only a moment for others.
                    val next = if (found.isEmpty()) announced.receiveCatching().getOrNull()
                        else withTimeoutOrNull(1_500) { announced.receiveCatching().getOrNull() }
                    val c = resolve(nsd, next ?: break) ?: continue
                    found[c.id.ifEmpty { c.name }] = c
                    if (enough(c)) break
                }
            }
        } finally {
            try { nsd.stopServiceDiscovery(listener) } catch (_: IllegalArgumentException) {} // never started
        }
        return found.values.toList()
    }

    @Suppress("DEPRECATION") // resolveService and host: the replacements need API 34
    private suspend fun resolve(nsd: NsdManager, info: NsdServiceInfo): Computer? = withTimeoutOrNull(4_000) {
        suspendCancellableCoroutine { cont ->
            nsd.resolveService(info, object : NsdManager.ResolveListener {
                override fun onServiceResolved(i: NsdServiceInfo) {
                    val address = (if (Build.VERSION.SDK_INT >= 34) i.hostAddresses.find { it is Inet4Address } else null) ?: i.host
                    val id = i.attributes["id"]?.decodeToString().orEmpty()
                    if (cont.isActive) cont.resume(address?.hostAddress?.let { Computer(i.serviceName, it, i.port, id) })
                }
                override fun onResolveFailed(i: NsdServiceInfo, errorCode: Int) { if (cont.isActive) cont.resume(null) }
            })
        }
    }
}

private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
private fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }
