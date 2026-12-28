package local.claudewatch

import android.Manifest
import android.app.RemoteInput
import android.content.Intent
import android.net.Uri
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
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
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
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnItemScope
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CheckboxButton
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.FilledTonalButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ListHeader
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.RadioButton
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SwitchButton
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.TransformationSpec
import androidx.wear.compose.material3.lazy.rememberTransformationSpec
import androidx.wear.compose.material3.lazy.transformedHeight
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

// Same in every theme: they tell the status.
private val Amber = Color(0xFFFFC46B)
private val Green = Color(0xFF8FD6A0)
private val Grey = Color(0xFFB3ABA6)

class MainActivity : ComponentActivity() {
    private val target = MutableStateFlow<String?>(null)
    private var lit: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Bridge.init(this)
        Alerts.createChannels(this)
        if (savedInstanceState == null) route(intent)
        setContent {
            val theme by Look.theme.collectAsStateWithLifecycle()
            MaterialTheme(colorScheme = theme.colors) { App(target) }
        }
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
            composable("agent/{name}") { e -> AgentScreen(state, e.arguments?.getString("name").orEmpty(), nav) }
            composable("session/{id}") { e -> SessionScreen(state, e.arguments?.getString("id").orEmpty(), nav) }
            composable("request/{id}") { e -> RequestScreen(state, e.arguments?.getString("id").orEmpty(), nav) }
            composable("new") { NewScreen(nav) }
            composable("agents") { AgentsScreen() }
            composable("theme") { ThemeScreen() }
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
        item { ListHeader { Text(stringResource(R.string.home_network)) } }
        item { Note(stringResource(R.string.nearby_needed)) }
        if (refused) item { Note(stringResource(R.string.nearby_settings), Amber) }
        item { Button(onClick = { ask.launch(LOCAL_NETWORK) }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.allow)) } }
    }
    return allowed
}

// ---------- shared pieces ----------
/**
 * The items of a [Page]. On a round screen there is less room towards the top and the bottom: there items shrink to
 * follow the curve, and the last one can scroll up to where it fits whole.
 */
private class PageScope(private val list: TransformingLazyColumnScope, private val spec: TransformationSpec) {
    fun item(content: @Composable () -> Unit) = list.item { Curved(content) }
    fun items(count: Int, key: ((Int) -> Any)? = null, content: @Composable (Int) -> Unit) = list.items(count, key) { Curved { content(it) } }

    @Composable
    private fun TransformingLazyColumnItemScope.Curved(content: @Composable () -> Unit) = Box(
        Modifier.fillMaxWidth().transformedHeight(this, spec)
            .graphicsLayer { with(spec) { applyContainerTransformation(scrollProgress) } }
            .minimumVerticalContentPadding(top = 0.dp, bottom = ButtonDefaults.minimumVerticalListContentPadding),
        contentAlignment = Alignment.Center,
    ) { content() }
}

@Composable
private fun Page(topKey: Any? = null, content: PageScope.() -> Unit) {
    val list = rememberTransformingLazyColumnState()
    val spec = rememberTransformationSpec()
    LaunchedEffect(topKey) { if (topKey != null) list.scrollToItem(0) } // something urgent appeared at the top
    ScreenScaffold(scrollState = list) { padding ->
        TransformingLazyColumn(state = list, contentPadding = padding, modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(6.dp), horizontalAlignment = Alignment.CenterHorizontally) { PageScope(this, spec).content() }
    }
}

@Composable
private fun Note(text: String, color: Color = Grey) =
    Text(text, color = color, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodySmall, modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp))

@Composable
private fun Symbol(id: Int) = Icon(painterResource(id), contentDescription = null, modifier = Modifier.size(ButtonDefaults.IconSize))

@Composable
private fun Swatch(theme: Theme) = Box(Modifier.size(ButtonDefaults.IconSize).background(theme.colors.primary, CircleShape))

/** Runs a command and reports the outcome in a toast. */
@Composable
private fun rememberSender(): (ok: String?, block: suspend CoroutineScope.() -> Unit) -> Unit {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    return { ok, block ->
        scope.launch {
            val message = try { block(); ok } catch (e: Exception) { e.message ?: Bridge.text(R.string.network_error) }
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

@Composable
private fun statusColor(s: String) = when (s) { "busy" -> MaterialTheme.colorScheme.primary; "waiting" -> Amber; else -> Green }
@Composable
private fun statusText(s: Session) = when {
    s.stopping -> stringResource(R.string.status_stopping)
    s.status == "waiting" -> stringResource(R.string.status_waiting)
    s.status == "busy" -> s.activity.ifEmpty { stringResource(R.string.status_busy) }
    else -> stringResource(R.string.status_ready)
}

// ---------- screens ----------
@Composable
private fun HomeScreen(state: UiState, nav: NavHostController) {
    val context = LocalContext.current
    val alerts by AlertService.running.collectAsStateWithLifecycle()
    val theme by Look.theme.collectAsStateWithLifecycle()
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) AlertService.set(context, true)
        else Toast.makeText(context, Bridge.text(R.string.notifications_needed), Toast.LENGTH_SHORT).show()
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
        if (!state.connected) item { Note(stringResource(if (state.error.isEmpty()) R.string.connecting else R.string.unreachable_retrying), Amber) }
        val agents = state.choices
        requests(state, state.requests, nav) // from every agent: an urgent one must not wait behind a choice
        if (agents.size > 1) items(agents.size, key = { "a" + agents[it] }) { i -> AgentButton(state, agents[i]) { nav.navigate("agent/${Uri.encode(agents[i])}") } }
        else sessions(state, agents.firstOrNull(), nav) // nothing to choose
        item {
            SwitchButton(checked = alerts, modifier = Modifier.fillMaxWidth(), onCheckedChange = { on ->
                if (on && Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS) else AlertService.set(context, on)
            }, secondaryLabel = { Text(stringResource(R.string.alerts_note)) }) { Text(stringResource(R.string.alerts)) }
        }
        if (state.connected) item {
            FilledTonalButton(onClick = { nav.navigate("agents") }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_prompt) },
                secondaryLabel = { Text(state.agents.joinToString().ifEmpty { stringResource(R.string.agents_none) }, maxLines = 2, overflow = TextOverflow.Ellipsis) }) {
                Text(stringResource(R.string.agents))
            }
        }
        item {
            FilledTonalButton(onClick = { nav.navigate("theme") }, modifier = Modifier.fillMaxWidth(), icon = { Swatch(theme) },
                secondaryLabel = { Text(stringResource(theme.label)) }) { Text(stringResource(R.string.theme)) }
        }
        item {
            CompactButton(onClick = { if (confirmForget) Bridge.forget() else confirmForget = true },
                colors = ButtonDefaults.childButtonColors()) { Text(stringResource(if (confirmForget) R.string.unlink_confirm else R.string.unlink)) }
        }
    }
}

/** An agent to choose, with what is going on there. */
@Composable
private fun AgentButton(state: UiState, agent: String, onClick: () -> Unit) {
    val open = state.sessions.filter { it.agent == agent }
    val status = when {
        state.requests.any { it.agent == agent } || open.any { it.status == "waiting" } -> "waiting"
        open.any { it.status == "busy" } -> "busy"
        else -> "idle"
    }
    val count = if (open.isEmpty()) stringResource(R.string.no_session) else pluralStringResource(R.plurals.sessions, open.size, open.size)
    val text = when (status) {
        "waiting" -> "$count · ${stringResource(R.string.status_waiting)}"
        "busy" -> "$count · ${stringResource(R.string.status_busy)}"
        else -> count
    }
    FilledTonalButton(onClick = onClick, modifier = Modifier.fillMaxWidth(),
        secondaryLabel = { Text(text, color = if (open.isEmpty() && status == "idle") Grey else statusColor(status), maxLines = 2, overflow = TextOverflow.Ellipsis) }) { Text(agent) }
}

private fun PageScope.requests(state: UiState, list: List<Request>, nav: NavHostController) {
    items(list.size, key = { "r" + list[it].id }) { i ->
        val r = list[i]
        Button(onClick = { nav.navigate("request/${r.id}") }, modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(containerColor = Amber, contentColor = Color(0xFF2E1F00), secondaryContentColor = Color(0xFF4A3510)),
            secondaryLabel = { Text(state.label(r.agent, r.project), maxLines = 1, overflow = TextOverflow.Ellipsis) }) { Text(r.summary, maxLines = 2, overflow = TextOverflow.Ellipsis) }
    }
}

/** The sessions of one agent only, and a new one where the watch can start it. */
private fun PageScope.sessions(state: UiState, agent: String?, nav: NavHostController) {
    val list = state.sessions.filter { it.agent == agent }
    items(list.size, key = { list[it].id }) { i ->
        val s = list[i]
        val showTitle = s.agent != CLAUDE && s.title.isNotBlank()
        FilledTonalButton(onClick = { nav.navigate("session/${s.id}") }, modifier = Modifier.fillMaxWidth(),
            secondaryLabel = { Text(if (showTitle) "${s.project} · ${statusText(s)}" else statusText(s), color = statusColor(s.status), maxLines = if (showTitle) 2 else 1, overflow = TextOverflow.Ellipsis) }) {
            Text(if (showTitle) s.title else s.project, maxLines = if (showTitle) 2 else 1, overflow = TextOverflow.Ellipsis)
        }
    }
    if (state.connected && list.isEmpty()) item { Note(stringResource(R.string.no_session_open)) }
    if (state.connected && agent == CLAUDE && CLAUDE in state.agents) item {
        Button(onClick = { nav.navigate("new") }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_add) }) { Text(stringResource(R.string.new_session)) }
    }
}

/** The agent chosen on the home screen: only its requests and sessions. */
@Composable
private fun AgentScreen(state: UiState, agent: String, nav: NavHostController) {
    val asked = state.requests.filter { it.agent == agent }
    Page(topKey = "${state.connected} ${asked.firstOrNull()?.id}") {
        item { ListHeader { Text(agent) } }
        if (!state.connected) item { Note(stringResource(R.string.unreachable_retrying), Amber) }
        requests(state, asked, nav)
        sessions(state, agent, nav)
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
            item { ListHeader { Text(stringResource(R.string.session_closed)) } }
            item { Note(stringResource(if (state.connected) R.string.session_closed_note else R.string.connecting)) }
            return@Page
        }
        item { ListHeader { Text(s.project, maxLines = 1, overflow = TextOverflow.Ellipsis) } }
        item { Note(state.label(s.agent, statusText(s)), statusColor(s.status)) }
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
        if (s.queued > 0) item { Note(stringResource(R.string.queued), Amber) }
        if (s.status == "idle" && s.agent == CLAUDE) item {
            Button(onClick = { dictate(s.project) }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text(stringResource(R.string.write_to, s.agent.substringBefore(' '))) }
        }
        if (s.status != "idle" && s.canStop && !s.stopping) item {
            FilledTonalButton(onClick = { send(null) { Bridge.stop(id) } }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_stop) }) { Text(stringResource(R.string.stop)) }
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
    if (r == null) { Page { item { Note(stringResource(R.string.connecting)) } }; return }
    if (r.questions.isNotEmpty()) { QuestionPage(r) { finish(true, false, "", it) }; return }
    confirming?.let { always ->
        ConfirmPage(r, always, !sending, onYes = { finish(true, always, "", emptyMap()) }, onBack = { confirming = null })
        return
    }

    Page {
        item { ListHeader { Text(state.label(r.agent, r.project), maxLines = 1, overflow = TextOverflow.Ellipsis) } }
        item { Text(r.summary, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp)) }
        if (r.detail.isNotEmpty()) item {
            Text(r.detail, fontFamily = if (r.tool == "ExitPlanMode") null else FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp,
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(14.dp)).padding(12.dp))
        }
        item {
            Button(onClick = { if (r.risky) confirming = false else finish(true, false, "", emptyMap()) }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_check) }) { Text(stringResource(R.string.allow)) }
        }
        item {
            FilledTonalButton(onClick = { finish(false, false, "", emptyMap()) }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_close) }) { Text(stringResource(R.string.deny)) }
        }
        item {
            FilledTonalButton(onClick = { explain(Bridge.text(R.string.explain_hint)) }, enabled = !sending, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text(stringResource(R.string.deny_explain)) }
        }
        if (r.always.isNotEmpty()) item {
            FilledTonalButton(onClick = { confirming = true }, enabled = !sending, modifier = Modifier.fillMaxWidth(),
                secondaryLabel = { Text(r.always, maxLines = 4, overflow = TextOverflow.Ellipsis) }) { Text(stringResource(R.string.always_allow)) }
        }
    }
}

/** Second step for anything that is not a read or an edit inside the project. */
@Composable
private fun ConfirmPage(r: Request, always: Boolean, enabled: Boolean, onYes: () -> Unit, onBack: () -> Unit) {
    androidx.activity.compose.BackHandler(onBack = onBack)
    Page(topKey = "confirm") {
        item { ListHeader { Text(stringResource(if (always) R.string.always_allow_title else R.string.confirm_title), color = Amber) } }
        item {
            Text(if (always) r.always else r.detail.ifEmpty { r.summary }, fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp,
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(14.dp)).padding(12.dp))
        }
        if (always) item { Note(stringResource(R.string.always_allow_note)) }
        item { FilledTonalButton(onClick = onBack, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_close) }) { Text(stringResource(R.string.back)) } }
        item { Button(onClick = onYes, enabled = enabled, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_check) }) { Text(stringResource(R.string.confirm_yes)) } }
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
        item { ListHeader { Text(if (r.questions.size > 1) stringResource(R.string.question_of, index + 1, r.questions.size) else r.project) } }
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
                enabled = picked.values.any { it }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.confirm)) }
        }
        item {
            FilledTonalButton(onClick = { other(Bridge.text(R.string.other_hint)) }, modifier = Modifier.fillMaxWidth(), icon = { Symbol(R.drawable.ic_mic) }) { Text(stringResource(R.string.other)) }
        }
    }
}

@Composable
private fun NewScreen(nav: NavHostController) {
    val send = rememberSender()
    var error by remember { mutableStateOf("") }
    var starting by remember { mutableStateOf(false) }
    var project by remember { mutableStateOf<Project?>(null) }
    var agent by remember { mutableStateOf<Agent?>(null) }
    val agents by produceState<List<Agent>?>(null) {
        value = try { Bridge.agents().filter { it.state == "on" && it.name == CLAUDE } } catch (e: Exception) { error = e.message ?: Bridge.text(R.string.network_error); emptyList() }
        agent = value?.singleOrNull() // nothing to choose
    }
    val projects by produceState<List<Project>?>(null, agent) {
        value = null
        val a = agent ?: return@produceState
        value = try { Bridge.projects(a.id) } catch (e: Exception) { error = e.message ?: Bridge.text(R.string.network_error); emptyList() }
    }
    val dictate = rememberDictation { text ->
        val p = project ?: return@rememberDictation
        val a = agent ?: return@rememberDictation
        starting = true
        send(Bridge.text(R.string.session_started)) {
            try { Bridge.newSession(a.id, p.path, text) } finally { starting = false }
            nav.popBackStack()
        }
    }
    Page {
        val choices = agents
        val choosing = agent == null && !choices.isNullOrEmpty()
        item { ListHeader { Text(stringResource(if (choosing) R.string.choose_agent else R.string.choose_project)) } }
        val list = projects
        when {
            starting -> item { Note(stringResource(R.string.starting)) }
            error.isNotEmpty() -> item { Note(error, Amber) }
            choices != null && choices.isEmpty() -> item { Note(stringResource(R.string.agents_none)) }
            choosing -> items(choices.size) { i ->
                FilledTonalButton(onClick = { agent = choices[i] }, modifier = Modifier.fillMaxWidth()) { Text(choices[i].name) }
            }
            list == null -> item { Note(stringResource(R.string.loading)) }
            list.isEmpty() -> item { Note(stringResource(R.string.no_projects, agent?.name.orEmpty())) }
            else -> items(list.size) { i ->
                FilledTonalButton(onClick = { project = list[i]; dictate(Bridge.text(R.string.new_hint)) }, modifier = Modifier.fillMaxWidth()) {
                    Text(list[i].name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/** The agents on the computer, each with a switch: connecting one adds its hooks there. */
@Composable
private fun AgentsScreen() {
    val send = rememberSender()
    var error by remember { mutableStateOf("") }
    var changing by remember { mutableStateOf("") }
    var agents by remember { mutableStateOf<List<Agent>?>(null) }
    val scope = rememberCoroutineScope()
    LifecycleResumeEffect(Unit) { // they may have been approved on the computer in the meantime
        val load = scope.launch {
            try { agents = Bridge.agents(); error = "" }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { error = e.message ?: Bridge.text(R.string.network_error) }
        }
        onPauseOrDispose { load.cancel() }
    }
    Page {
        item { ListHeader { Text(stringResource(R.string.agents)) } }
        val list = agents
        if (error.isNotEmpty()) item { Note(error, Amber) }
        else if (list == null) item { Note(stringResource(R.string.loading)) }
        items(list.orEmpty().size) { i ->
            val a = list!![i]
            SwitchButton(checked = a.state == "on" || a.state == "review", enabled = changing.isEmpty() && a.state != "missing", modifier = Modifier.fillMaxWidth(),
                onCheckedChange = { on ->
                    changing = a.id
                    send(null) { try { agents = Bridge.setAgent(a.id, on) } finally { changing = "" } }
                },
                secondaryLabel = {
                    Text(stringResource(when {
                        changing == a.id -> R.string.agent_changing
                        a.state == "on" -> R.string.agent_on
                        a.state == "review" -> R.string.agent_review
                        a.state == "missing" -> R.string.agent_missing
                        else -> R.string.agent_off
                    }))
                }) { Text(a.name) }
        }
        list?.find { it.state == "review" }?.let { item { Note(stringResource(R.string.agent_review_note, it.name), Amber) } }
        if (list != null) item { Note(stringResource(R.string.agents_note)) }
    }
}

/** Applied at once, so the screen itself is the preview. */
@Composable
private fun ThemeScreen() {
    val current by Look.theme.collectAsStateWithLifecycle()
    Page {
        item { ListHeader { Text(stringResource(R.string.theme)) } }
        items(Theme.entries.size) { i ->
            val t = Theme.entries[i]
            RadioButton(selected = t == current, onSelect = { Look.set(t) }, modifier = Modifier.fillMaxWidth(), icon = { Swatch(t) }) { Text(stringResource(t.label)) }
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
        busy = if (code == null) Bridge.text(R.string.accept_on, c.name) else Bridge.text(R.string.pairing)
        try {
            Bridge.pair(c, code) { check = it }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is BridgeError && e.code == 501) entering = "code" // no screen to ask on, or a code is already shown
            message = if (e is BridgeError) e.message!! else Bridge.text(R.string.host_unreachable, c.name)
        } finally { busy = ""; check = "" }
    }
    val search: suspend () -> Unit = {
        busy = Bridge.text(R.string.searching); message = ""
        found = try { Bridge.discover() } finally { busy = "" }
        when (found.size) {
            0 -> message = Bridge.text(R.string.none_found)
            1 -> connect(found[0], null)
        }
    }
    LaunchedEffect(Unit) { if (state.fresh) search() }

    when (entering) {
        "address" -> Keypad(stringResource(R.string.address_title), dot = true, max = 15) { text ->
            entering = ""
            if (Regex("""\d{1,3}(\.\d{1,3}){3}""").matches(text)) scope.launch { connect(Computer(text, text, DEFAULT_PORT), null) }
            else message = Bridge.text(R.string.address_invalid)
        }
        "code" -> Keypad(stringResource(R.string.code_title), dot = false, max = 6) { code ->
            entering = ""
            computer?.let { scope.launch { connect(it, code) } }
        }
        else -> Page(topKey = busy) {
            item { ListHeader { Text(stringResource(R.string.connect_title)) } }
            if (busy.isNotEmpty()) {
                item { Note(busy) }
                if (check.isNotEmpty()) {
                    item { Text(check, style = MaterialTheme.typography.displayMedium, color = MaterialTheme.colorScheme.primary) }
                    item { Note(stringResource(R.string.same_number)) }
                }
                return@Page
            }
            if (message.isNotEmpty()) item { Note(message, Amber) }
            if (found.size > 1) items(found.size) { i ->
                Button(onClick = { scope.launch { connect(found[i], null) } }, modifier = Modifier.fillMaxWidth()) { Text(found[i].name) }
            }
            item { FilledTonalButton(onClick = { scope.launch { search() } }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.search)) } }
            item { FilledTonalButton(onClick = { entering = "address" }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.enter_address)) } }
        }
    }
}

/** Sized as fractions of the screen, on three wide rows: a fourth one would end where a round screen is too narrow. */
@Composable
private fun Keypad(title: String, dot: Boolean, max: Int, onDone: (String) -> Unit) {
    var text by remember(title) { mutableStateOf("") }
    val rows = listOf("123<", if (dot) "456." else "456 ", "7890")
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val side = maxHeight
        Column(Modifier.fillMaxSize().padding(top = side * 0.13f, bottom = side * if (dot) 0.05f else 0.17f), horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.fillMaxWidth(0.7f).height(side * 0.12f), contentAlignment = Alignment.Center) {
                Text(text.ifEmpty { title }, color = if (text.isEmpty()) Grey else MaterialTheme.colorScheme.primary, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = if (text.isEmpty()) MaterialTheme.typography.bodySmall else MaterialTheme.typography.titleMedium)
            }
            for (row in rows) Row(Modifier.fillMaxWidth(0.84f).weight(1f).padding(vertical = 1.5.dp), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                for (k in row) {
                    val key = Modifier.weight(1f).fillMaxHeight()
                    if (k == ' ') Spacer(key)
                    else FilledTonalButton(modifier = key, contentPadding = PaddingValues(0.dp), onClick = {
                        text = if (k == '<') text.dropLast(1) else (text + k).take(max)
                        if (!dot && text.length == max) onDone(text)
                    }) { Text(if (k == '<') "⌫" else "$k", textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth()) }
                }
            }
            if (dot) Button(onClick = { onDone(text) }, enabled = text.length >= 7, contentPadding = PaddingValues(0.dp),
                modifier = Modifier.padding(top = 1.5.dp).fillMaxWidth(0.36f).height(side * 0.15f)) { Text("OK", textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth()) }
        }
    }
}
