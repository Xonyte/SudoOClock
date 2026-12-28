package local.claudewatch

import android.content.Context
import android.content.SharedPreferences
import androidx.annotation.StringRes
import androidx.compose.ui.graphics.Color
import androidx.core.content.edit
import androidx.wear.compose.material3.ColorScheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Accent and surfaces only: the background stays black, and the colors that mean a status are the same in every theme. */
enum class Theme(@StringRes val label: Int, val colors: ColorScheme) {
    CLAY(R.string.theme_clay, palette(0xFFE8956B, 0xFF3A1505, 0xFF6B2F14, 0xFFFFDBCB, 0xFF26211F, 0xFFF3ECE8, 0xFFCFC5C0)),
    OCEAN(R.string.theme_ocean, palette(0xFF7FB4F0, 0xFF04243F, 0xFF1B4468, 0xFFD0E5FF, 0xFF1E2329, 0xFFE9EEF4, 0xFFC1C9D2)),
    VIOLET(R.string.theme_violet, palette(0xFFB9A2F2, 0xFF24104F, 0xFF47317F, 0xFFE9DDFF, 0xFF24212A, 0xFFEFEBF5, 0xFFC9C4D2)),
    ROSE(R.string.theme_rose, palette(0xFFF09AB5, 0xFF450A21, 0xFF742A45, 0xFFFFD9E3, 0xFF282023, 0xFFF6EBEE, 0xFFD1C4C8)),
    MONO(R.string.theme_mono, palette(0xFFE4E1DF, 0xFF1F1D1C, 0xFF4A4745, 0xFFF5F2F0, 0xFF222121, 0xFFF0EEED, 0xFFC8C5C3)),
}

private fun palette(primary: Long, onPrimary: Long, container: Long, onContainer: Long, surface: Long, onSurface: Long, onSurfaceVariant: Long) =
    ColorScheme(
        primary = Color(primary), onPrimary = Color(onPrimary),
        primaryContainer = Color(container), onPrimaryContainer = Color(onContainer),
        surfaceContainer = Color(surface), onSurface = Color(onSurface), onSurfaceVariant = Color(onSurfaceVariant),
    )

/** The chosen theme. Kept apart from the pairing data, which is wiped when the computer is unlinked. */
object Look {
    private lateinit var prefs: SharedPreferences
    private val _theme = MutableStateFlow(Theme.CLAY)
    val theme: StateFlow<Theme> = _theme

    /** Called by [Bridge.init], which every way into the app goes through. */
    fun init(c: Context) {
        prefs = c.getSharedPreferences("look", Context.MODE_PRIVATE)
        val saved = prefs.getString("theme", null)
        _theme.value = Theme.entries.find { it.name == saved } ?: Theme.CLAY
    }

    fun set(theme: Theme) {
        prefs.edit { putString("theme", theme.name) }
        _theme.value = theme
    }
}
