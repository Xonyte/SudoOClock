package local.claudewatch

import android.Manifest
import android.app.RemoteInput
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.navigation.NavHostController
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CheckboxButton
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.FilledTonalButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ListHeader
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SwitchButton
import androidx.wear.compose.material3.Text
import androidx.wear.compose.navigation.SwipeDismissableNavHost
import androidx.wear.compose.navigation.composable
import androidx.wear.compose.navigation.rememberSwipeDismissableNavController
import androidx.wear.input.RemoteInputIntentHelper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

private val Clay = Color(0xFFE8956B)
private val Amber = Color(0xFFFFC46B)
private val Green = Color(0xFF8FD6A0)
private val Grey = Color(0xFFB3ABA6)
private val colors = ColorScheme(
    primary = Clay, onPrimary = Color(0xFF3A1505),
    primaryContainer = Color(0xFF6B2F14), onPrimaryContainer = Color(0xFFFFDBCB),
    surfaceContainer = Color(0xFF26211F), onSurface = Color(0xFFF3ECE8), onSurfaceVariant = Color(0xFFCFC5C0),
)

class MainActivity : ComponentActivity() {
    private val target = MutableStateFlow<String?>(null)
    private var lit: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Bridge.init(this)
        Alerts.createChannels(this)
        if (savedInstanceState == null) route(intent)
        setContent { MaterialTheme(colorScheme = colors) { App(target) } }
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); route(intent) }

    private fun route(i: Intent) {
        // Opened by an alert: light up the screen. Not above the lock: off the wrist nobody can answer.
        val alert = i.hasExtra(EXTRA_REQUEST) || i.hasExtra(EXTRA_SESSION)
        setTurnScreenOn(alert)
        if (alert) { // Wear OS would turn it off again after a few seconds: leave time to read
            lit?.cancel()
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            lit = lifecycleScope.launch { delay(20_000); window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
        }
        i.getStringExtra(EXTRA_REQUEST)?.let { target.value = "request/$it" }
        i.getStringExtra(EXTRA_SESSION)?.let { target.value = "session/$it" }
    }

    override fun onStart() { super.onStart(); Alerts.appVisible = true; Bridge.acquire() }
    override fun onStop() { Alerts.appVisible = false; Bridge.release(); super.onStop() }
}

@Composable
private fun App(target: MutableStateFlow<String?>) {
    val state by Bridge.state.collectAsStateWithLifecycle()
    AppScaffold {
        if (!lanAllowed()) return@AppScaffold
        if (!state.paired) { PairScreen(state); return@AppScaffold }
        val nav = rememberSwipeDismissableNavController()
        SwipeDismissableNavHost(nav, startDestination = "home") {
            composable("home") { HomeScreen(state, nav) }
            composable("session/{id}") { e -> SessionScreen(state, e.arguments?.getString("id").orEmpty(), nav) }
            composable("request/{id}") { e -> RequestScreen(state, e.arguments?.getString("id").orEmpty(), nav) }
            composable("new") { NewScreen(nav) }
        }
        val next by target.collectAsStateWithLifecycle()
        LaunchedEffect(next) {
            next?.let { nav.popBackStack("home", false); nav.navigate(it); target.value = null }
        }
    }
}

/** Android 17 asks before an app may talk to the home network. Shows the request until it is granted. */
@Composable
private fun lanAllowed(): Boolean {
    var allowed by remember { mutableStateOf(Bridge.canReachLan()) }
    var refused by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) { allowed = Bridge.canReachLan(); onPauseOrDispose {} } // may change in Settings
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed = it; refused = !it }
    if (!allowed) Page {
        item { ListHeader { Text("Rete di casa") } }
        item { Note("Serve il permesso \"dispositivi vicini\" per parlare con il computer.") }
        if (refused) item { Note("Se non compare la richiesta, attivalo in Impostazioni > App > Sudo O'Clock > Autorizzazioni", Amber) }
        item { Button(onClick = { ask.launch(LOCAL_NETWORK) }, modifier = Modifier.fillMaxWidth()) { Text("Consenti") } }
    }
    return allowed
}

// ---------- shared pieces ----------
@Composable
private fun Page(topKey: Any? = null, content: TransformingLazyColumnScope.() -> Unit) {
    val list = rememberTransformingLazyColumnState()
    LaunchedEffect(topKey) { if (topKey != null) list.scrollToItem(0) } // something urgent appeared at the top
    ScreenScaffold(scrollState = list) { padding ->
        TransformingLazyColumn(state = list, contentPadding = padding, modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(6.dp), horizontalAlignment = Alignment.CenterHorizontally, content = content)
    }
}

@Composable
private fun Note(text: String, color: Color = Grey) =
    Text(text, color = color, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodySmall, modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp))

@Composable
private fun Symbol(id: Int) = Icon(painterResource(id), contentDescription = null, modifier = Modifier.size(ButtonDefaults.IconSize))

/** Runs a command and reports the outcome in a toast. */
@Composable
private fun rememberSender(): (ok: String?, block: suspend CoroutineScope.() -> Unit) -> Unit {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    return { ok, block ->
        scope.launch {
            val message = try { block(); ok } catch (e: Exception) { e.message ?: "Errore di rete" }
            if (message != null) Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
        }
    }
}

/** System text entry: voice, keyboard or handwriting. */
@Composable
private fun rememberDictation(onText: (String) -> Unit): (String) -> Unit {
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val text = r.data?.let { RemoteInput.getResultsFromIntent(it) }?.getCharSequence("text")?.toString()?.trim()
        if (!text.isNullOrEmpty()) onText(text)
    }
    return { label ->
        val intent = RemoteInputIntentHelper.createActionRemoteInputIntent()
        RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(RemoteInput.Builder("text").setLabel(label).build()))
        launcher.launch(intent)
    }
}

private fun statusColor(s: String) = when (s) { "busy" -> Clay; "waiting" -> Amber; else -> Green }
private fun statusText(s: Session) = when {
    s.stopping -> "Si ferma al prossimo passo"
    s.status == "waiting" -> "Aspetta te"
    s.status == "busy" -> s.activity.ifEmpty { "Al lavoro" }
    else -> "Pronto"
}

// ---------- screens ----------
@Composable
private fun HomeScreen(state: UiState, nav: NavHostController) {
    val context = LocalContext.current
    val alerts by AlertService.running.collectAsStateWithLifecycle()
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) AlertService.set(context, true)
        else Toast.makeText(context, "Servono le notifiche", Toast.LENGTH_SHORT).show()
    }
    LaunchedEffect(Unit) { // right after pairing, so that sessions show up without opening the app
        if (Bridge.justPaired) {
            Bridge.justPaired = false
            if (Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS) else AlertService.set(context, true)
        }
    }
    var confirmForget by remember { mutableStateOf(false) }
    Page(topKey = "${state.connected} ${state.requests.firstOrNull()?.id}") {
        item { ListHeader { Text(state.host.ifEmpty { "Sudo O'Clock" }) } }
        if (!state.connected) item { Note(if (state.error.isEmpty()) "Mi collego al computer…" else "Computer non raggiungibile. Riprovo…", Amber) }
        items(state.requests.size, key = { "r" + state.requests[it].id }) { i ->
            val r = state.requests[i]
            Button(onClick = { nav.navigate("request/${r.id}") }, modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(containerColor = Amber, contentColor = Color(0xFF2E1F00), secondaryContentColor = Color(0xFF4A3510)),
                secondaryLabel = { Text(r.project, maxLines = 1) }) { Text(r.summary, maxLines = 2, overflow = TextOverflow.Ellipsis) }
        }
        items(state.sessions.size, key = { state.sessions[it].id }) { i ->
            val s = state.sessions[i]
            FilledTonalButton(onClick = { nav.navigate("session/${s.id}") }, modifier = Modifier.fillMaxWidth(),
                secondaryLabel = { Text(statusText(s), color = statusColor(s.status), maxLines = 1, overflow = TextOverflow.Ellipsis) }) {
                Text(s.project, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (state.connected && state.sessions.isEmpty()) item { Note("Nessuna sessione aperta sul computer") }
        if (state.connected) item {
            Button(onClick = { nav.navigate("new") }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_add) }) { Text("Nuova sessione") }
        }
        item {
            SwitchButton(checked = alerts, modifier = Modifier.fillMaxWidth(), onCheckedChange = { on ->
                if (on && Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS) else AlertService.set(context, on)
            }, secondaryLabel = { Text("Anche ad app chiusa") }) { Text("Avvisi") }
        }
        item {
            CompactButton(onClick = { if (confirmForget) Bridge.forget() else confirmForget = true },
                colors = ButtonDefaults.childButtonColors()) { Text(if (confirmForget) "Tocca per confermare" else "Scollega dal computer") }
        }
    }
}

@Composable
private fun SessionScreen(state: UiState, id: String, nav: NavHostController) {
    val send = rememberSender()
    val s = state.sessions.find { it.id == id }
    val dictate = rememberDictation { text ->
        send(null) { Bridge.prompt(id, text) }
    }
    val context = LocalContext.current
    LaunchedEffect(id) { NotificationManagerCompat.from(context).cancel("done-$id", 0) } // being read right now
    Page {
        if (s == null) {
            item { ListHeader { Text("Sessione chiusa") } }
            item { Note(if (state.connected) "Non è più aperta sul computer" else "Mi collego al computer…") }
            return@Page
        }
        item { ListHeader { Text(s.project, maxLines = 1, overflow = TextOverflow.Ellipsis) } }
        item { Note(statusText(s), statusColor(s.status)) }
        val requests = state.requests.filter { it.sessionId == id }
        items(requests.size, key = { requests[it].id }) { i ->
            Button(onClick = { nav.navigate("request/${requests[i].id}") }, modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(containerColor = Amber, contentColor = Color(0xFF2E1F00))) {
                Text(requests[i].summary, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (s.title.isNotEmpty()) item {
            Text("› ${s.title}", color = Grey, style = MaterialTheme.typography.bodySmall, modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp))
        }
        if (s.last.isNotEmpty() && s.status == "idle") item {
            Text(s.last, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp))
        }
        if (s.queued > 0) item { Note("Messaggio in coda: parte appena la sessione risponde", Amber) }
        if (s.status == "idle") item { // only once Claude has finished or was stopped
            Button(onClick = { dictate(s.project) }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text("Scrivi a Claude") }
        }
        if (s.status != "idle" && !s.stopping) item {
            FilledTonalButton(onClick = { send(null) { Bridge.stop(id) } }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_stop) }) { Text("Ferma") }
        }
    }
}

@Composable
private fun RequestScreen(state: UiState, id: String, nav: NavHostController) {
    val send = rememberSender()
    val r = state.requests.find { it.id == id }
    var sending by remember { mutableStateOf(false) }
    var confirming by remember(id) { mutableStateOf<Boolean?>(null) } // null, or whether "always" was asked
    val finish: (Boolean, Boolean, String, Map<String, String>) -> Unit = { allow, always, message, answers ->
        if (!sending) {
            sending = true
            send(null) { try { Bridge.answer(id, allow, always, confirming != null, message, answers) } finally { sending = false } }
        }
    }
    val explain = rememberDictation { finish(false, false, it, emptyMap()) }
    // Answered here, on the computer or on a notification: nothing left to show.
    LaunchedEffect(r == null && state.connected) { if (r == null && state.connected) nav.popBackStack() }
    if (r == null) { Page { item { Note("Mi collego al computer…") } }; return }
    if (r.questions.isNotEmpty()) { QuestionPage(r) { finish(true, false, "", it) }; return }
    confirming?.let { always ->
        ConfirmPage(r, always, !sending, onYes = { finish(true, always, "", emptyMap()) }, onBack = { confirming = null })
        return
    }

    Page {
        item { ListHeader { Text(r.project, maxLines = 1, overflow = TextOverflow.Ellipsis) } }
        item { Text(r.summary, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp)) }
        if (r.detail.isNotEmpty()) item {
            Text(r.detail, fontFamily = if (r.tool == "ExitPlanMode") null else FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp,
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(14.dp)).padding(12.dp))
        }
        item {
            Button(onClick = { if (r.risky) confirming = false else finish(true, false, "", emptyMap()) }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_check) }) { Text("Consenti") }
        }
        item {
            FilledTonalButton(onClick = { finish(false, false, "", emptyMap()) }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_close) }) { Text("Nega") }
        }
        item {
            FilledTonalButton(onClick = { explain("Cosa deve fare invece?") }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text("Nega e spiega") }
        }
        if (r.always.isNotEmpty()) item {
            FilledTonalButton(onClick = { confirming = true }, enabled = !sending, modifier = Modifier.fillMaxWidth(),
                secondaryLabel = { Text(r.always, maxLines = 4, overflow = TextOverflow.Ellipsis) }) { Text("Consenti sempre") }
        }
    }
}

/** Second step for anything that is not a read or an edit inside the project. */
@Composable
private fun ConfirmPage(r: Request, always: Boolean, enabled: Boolean, onYes: () -> Unit, onBack: () -> Unit) {
    androidx.activity.compose.BackHandler(onBack = onBack)
    Page(topKey = "confirm") {
        item { ListHeader { Text(if (always) "Consenti sempre?" else "Confermi?", color = Amber) } }
        item {
            Text(if (always) r.always else r.detail.ifEmpty { r.summary }, fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp,
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(14.dp)).padding(12.dp))
        }
        if (always) item { Note("Claude non te lo chiederà più") }
        item { FilledTonalButton(onClick = onBack, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_close) }) { Text("Indietro") } }
        item { Button(onClick = onYes, enabled = enabled, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_check) }) { Text("Sì, consenti") } }
    }
}

@Composable
private fun QuestionPage(r: Request, onDone: (Map<String, String>) -> Unit) {
    var index by remember(r.id) { mutableStateOf(0) }
    val answers = remember(r.id) { mutableStateMapOf<String, String>() }
    val q = r.questions[index]
    val picked = remember(r.id, index) { mutableStateMapOf<String, Boolean>() }
    val choose: (String) -> Unit = {
        answers[q.question] = it
        if (index < r.questions.lastIndex) index++ else onDone(answers.toMap())
    }
    val other = rememberDictation(choose)
    Page {
        item { ListHeader { Text(if (r.questions.size > 1) "${index + 1} di ${r.questions.size}" else r.project) } }
        item { Text(q.question, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp)) }
        items(q.options.size) { i ->
            val o = q.options[i]
            val description: (@Composable androidx.compose.foundation.layout.RowScope.() -> Unit)? =
                if (o.description.isEmpty()) null else ({ Text(o.description, maxLines = 3, overflow = TextOverflow.Ellipsis) })
            if (q.multi) CheckboxButton(checked = picked[o.label] == true, onCheckedChange = { picked[o.label] = it }, modifier = Modifier.fillMaxWidth(),
                secondaryLabel = description) { Text(o.label) }
            else FilledTonalButton(onClick = { choose(o.label) }, modifier = Modifier.fillMaxWidth(), secondaryLabel = description) { Text(o.label) }
        }
        if (q.multi) item {
            Button(onClick = { choose(q.options.map { it.label }.filter { picked[it] == true }.joinToString(", ")) },
                enabled = picked.values.any { it }, modifier = Modifier.fillMaxWidth()) { Text("Conferma") }
        }
        item {
            FilledTonalButton(onClick = { other("La tua risposta") }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text("Altro…") }
        }
    }
}

@Composable
private fun NewScreen(nav: NavHostController) {
    val send = rememberSender()
    var error by remember { mutableStateOf("") }
    var starting by remember { mutableStateOf(false) }
    var project by remember { mutableStateOf<Project?>(null) }
    val projects by produceState<List<Project>?>(null) {
        value = try { Bridge.projects() } catch (e: Exception) { error = e.message ?: "Errore di rete"; emptyList() }
    }
    val dictate = rememberDictation { text ->
        val p = project ?: return@rememberDictation
        starting = true
        send("Sessione avviata") {
            try { Bridge.newSession(p.path, text) } finally { starting = false }
            nav.popBackStack()
        }
    }
    Page {
        item { ListHeader { Text("Scegli il progetto") } }
        val list = projects
        when {
            starting -> item { Note("Avvio la sessione…") }
            error.isNotEmpty() -> item { Note(error, Amber) }
            list == null -> item { Note("Carico…") }
            list.isEmpty() -> item { Note("Apri prima una cartella con Claude Code sul computer") }
            else -> items(list.size) { i ->
                FilledTonalButton(onClick = { project = list[i]; dictate("Cosa deve fare?") }, modifier = Modifier.fillMaxWidth()) {
                    Text(list[i].name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/** Finds the computer by itself; a click on the computer does the rest. Address and code are the way out when that fails. */
@Composable
private fun PairScreen(state: UiState) {
    val scope = rememberCoroutineScope()
    var entering by remember { mutableStateOf("") } // "", "address" or "code"
    var computer by remember { mutableStateOf<Computer?>(null) }
    var found by remember { mutableStateOf<List<Computer>>(emptyList()) }
    var busy by remember { mutableStateOf("") }
    var check by remember { mutableStateOf("") }
    var message by remember { mutableStateOf(state.error) }
    androidx.activity.compose.BackHandler(entering.isNotEmpty()) { entering = "" }

    val view = LocalView.current
    DisposableEffect(busy.isNotEmpty()) { // the screen going off would drop the Wi-Fi while waiting for the click
        view.keepScreenOn = busy.isNotEmpty()
        onDispose { view.keepScreenOn = false }
    }

    val connect: suspend (Computer, String?) -> Unit = { c, code ->
        computer = c; message = ""; check = ""
        busy = if (code == null) "Accetta la richiesta su ${c.name}" else "Collego…"
        try {
            Bridge.pair(c, code) { check = it }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is BridgeError && e.code == 501) entering = "code" // no screen to ask on, or a code is already shown
            message = if (e is BridgeError) e.message!! else "${c.name} non raggiungibile"
        } finally { busy = ""; check = "" }
    }
    val search: suspend () -> Unit = {
        busy = "Cerco il computer…"; message = ""
        found = try { Bridge.discover() } finally { busy = "" }
        when (found.size) {
            0 -> message = "Nessun computer trovato. Aprici Claude Code e controlla che sia sulla stessa Wi-Fi."
            1 -> connect(found[0], null)
        }
    }
    LaunchedEffect(Unit) { if (state.fresh) search() }

    when (entering) {
        "address" -> Keypad("Indirizzo del computer", dot = true, max = 15) { text ->
            entering = ""
            if (Regex("""\d{1,3}(\.\d{1,3}){3}""").matches(text)) scope.launch { connect(Computer(text, text, DEFAULT_PORT), null) }
            else message = "Indirizzo non valido"
        }
        "code" -> Keypad("Codice sul computer", dot = false, max = 6) { code ->
            entering = ""
            computer?.let { scope.launch { connect(it, code) } }
        }
        else -> Page(topKey = busy) {
            item { ListHeader { Text("Collega il computer") } }
            if (busy.isNotEmpty()) {
                item { Note(busy) }
                if (check.isNotEmpty()) {
                    item { Text(check, style = MaterialTheme.typography.displayMedium, color = Clay) }
                    item { Note("Deve essere lo stesso numero") }
                }
                return@Page
            }
            if (message.isNotEmpty()) item { Note(message, Amber) }
            if (found.size > 1) items(found.size) { i ->
                Button(onClick = { scope.launch { connect(found[i], null) } }, modifier = Modifier.fillMaxWidth()) { Text(found[i].name) }
            }
            item { FilledTonalButton(onClick = { scope.launch { search() } }, modifier = Modifier.fillMaxWidth()) { Text("Cerca") } }
            item { FilledTonalButton(onClick = { entering = "address" }, modifier = Modifier.fillMaxWidth()) { Text("Scrivi l’indirizzo") } }
        }
    }
}

@Composable
private fun Keypad(title: String, dot: Boolean, max: Int, onDone: (String) -> Unit) {
    var text by remember(title) { mutableStateOf("") }
    val rows = listOf("123", "456", "789", if (dot) ".0<" else " 0<")
    Column(Modifier.fillMaxSize().padding(top = 22.dp, bottom = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(text.ifEmpty { title }, color = if (text.isEmpty()) Grey else Clay, maxLines = 1,
            style = if (text.isEmpty()) MaterialTheme.typography.bodySmall else MaterialTheme.typography.titleMedium, modifier = Modifier.height(24.dp))
        for (row in rows) Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            for (k in row) {
                val key = Modifier.size(width = 46.dp, height = 34.dp)
                if (k == ' ') androidx.compose.foundation.layout.Spacer(key)
                else FilledTonalButton(modifier = key, contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp), onClick = {
                    text = if (k == '<') text.dropLast(1) else (text + k).take(max)
                    if (!dot && text.length == max) onDone(text)
                }) { Text(if (k == '<') "⌫" else "$k", textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth()) }
            }
        }
        if (dot) CompactButton(onClick = { onDone(text) }, enabled = text.length >= 7) { Text("OK") }
    }
}
