package io.github.catundercar.dudu

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import kotlin.math.roundToInt

class MainActivity : TauriActivity() {
  override val handleBackNavigation: Boolean = false

  private data class InsetsSnapshot(
    val topDp: Int = 0,
    val bottomDp: Int = 0,
    val leftDp: Int = 0,
    val rightDp: Int = 0,
    val imeDp: Int = 0,
    val imeVisible: Boolean = false,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private var duduWebView: WebView? = null
  @Volatile private var currentInsets = InsetsSnapshot()
  @Volatile private var pendingDeepLinkUrl: String? = null
  @Volatile private var deepLinkSeq: Long = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    applySystemBarAppearance(isLight = false)
    setupInsetsListener()
    setupBackNavigation()
    handleDeepLinkIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleDeepLinkIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    pushRuntimeStateToWebView()
    if (pendingDeepLinkUrl != null) {
      deliverPendingDeepLink(deepLinkSeq, attemptsLeft = 10)
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    duduWebView = webView
    webView.setBackgroundColor(Color.parseColor("#141517"))
    webView.addJavascriptInterface(DuduAndroidBridge(), "DuduAndroid")

    // Push initial platform flags, safe-area insets, local IPv4s, and any cold-launch deep link
    pushRuntimeStateToWebView()
    mainHandler.postDelayed({ pushRuntimeStateToWebView() }, 150)
    mainHandler.postDelayed({ pushRuntimeStateToWebView() }, 500)
    mainHandler.postDelayed({ pushRuntimeStateToWebView() }, 1200)

    if (pendingDeepLinkUrl != null) {
      deliverPendingDeepLink(deepLinkSeq, attemptsLeft = 15)
    }
  }

  private fun setupInsetsListener() {
    val contentView: View = window.decorView.findViewById(android.R.id.content) ?: return
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val sysBars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
      val imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime()) && ime.bottom > 0

      // Apply bottom IME padding directly on the content root so the WebView shrinks reliably
      // above the soft keyboard on Android 15+ edge-to-edge as well as older API levels.
      val targetBottomPadding = if (imeVisible) ime.bottom else 0
      if (view.paddingBottom != targetBottomPadding) {
        view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, targetBottomPadding)
      }

      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      val nextSnapshot = InsetsSnapshot(
        topDp = (sysBars.top / density).roundToInt().coerceAtLeast(0),
        bottomDp = if (imeVisible) 0 else (sysBars.bottom / density).roundToInt().coerceAtLeast(0),
        leftDp = (sysBars.left / density).roundToInt().coerceAtLeast(0),
        rightDp = (sysBars.right / density).roundToInt().coerceAtLeast(0),
        imeDp = if (imeVisible) (ime.bottom / density).roundToInt().coerceAtLeast(0) else 0,
        imeVisible = imeVisible,
      )

      if (nextSnapshot != currentInsets) {
        currentInsets = nextSnapshot
        pushInsetsToWebView(nextSnapshot)
      }

      windowInsets
    }
    ViewCompat.requestApplyInsets(contentView)
  }

  private fun setupBackNavigation() {
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val webView = duduWebView
        if (webView == null) {
          moveTaskToBack(true)
          return
        }
        val script =
          "(function(){try{return typeof window.__DUDU_HANDLE_BACK__==='function'?Boolean(window.__DUDU_HANDLE_BACK__()):false;}catch(_e){return false;}})()"
        webView.evaluateJavascript(script) { result ->
          if (result?.trim() != "true") {
            runOnUiThread {
              moveTaskToBack(true)
            }
          }
        }
      }
    }
    onBackPressedDispatcher.addCallback(this, callback)
  }

  private fun applySystemBarAppearance(isLight: Boolean) {
    try {
      val controller = WindowInsetsControllerCompat(window, window.decorView)
      controller.isAppearanceLightStatusBars = isLight
      controller.isAppearanceLightNavigationBars = isLight
    } catch (_: Throwable) {
      // Ignore on unsupported OEM ROMs
    }
  }

  private fun pushRuntimeStateToWebView() {
    val webView = duduWebView ?: return
    val ipsJson = collectLocalIpv4sJson()
    val snap = currentInsets
    val js = buildString {
      append("(function(){try{")
      append("window.__DUDU_ANDROID__=true;")
      append("window.__DUDU_PLATFORM__='android';")
      append("window.__DUDU_LOCAL_IPV4S__=").append(ipsJson).append(";")
      append("var r=document.documentElement;")
      append("if(r&&r.style){")
      append("r.style.setProperty('--android-safe-top','").append(snap.topDp).append("px');")
      append("r.style.setProperty('--android-safe-bottom','").append(snap.bottomDp).append("px');")
      append("r.style.setProperty('--android-safe-left','").append(snap.leftDp).append("px');")
      append("r.style.setProperty('--android-safe-right','").append(snap.rightDp).append("px');")
      append("r.style.setProperty('--android-ime-height','").append(snap.imeDp).append("px');")
      append("}")
      append("}catch(_e){}})()")
    }
    mainHandler.post {
      webView.evaluateJavascript(js, null)
    }
  }

  private fun pushInsetsToWebView(snap: InsetsSnapshot) {
    val webView = duduWebView ?: return
    val js = buildString {
      append("(function(){try{var r=document.documentElement;if(r&&r.style){")
      append("r.style.setProperty('--android-safe-top','").append(snap.topDp).append("px');")
      append("r.style.setProperty('--android-safe-bottom','").append(snap.bottomDp).append("px');")
      append("r.style.setProperty('--android-safe-left','").append(snap.leftDp).append("px');")
      append("r.style.setProperty('--android-safe-right','").append(snap.rightDp).append("px');")
      append("r.style.setProperty('--android-ime-height','").append(snap.imeDp).append("px');")
      append("}window.dispatchEvent(new CustomEvent('dudu:android-insets',{detail:")
      append(insetsToJson(snap))
      append("}));}catch(_e){}})()")
    }
    mainHandler.post {
      webView.evaluateJavascript(js, null)
    }
  }

  private fun handleDeepLinkIntent(intent: Intent?) {
    val data = intent?.data ?: return
    if (!"dudu".equals(data.scheme, ignoreCase = true)) {
      return
    }
    val rawUrl = data.toString().trim()
    if (rawUrl.isEmpty()) return
    pendingDeepLinkUrl = rawUrl
    deepLinkSeq += 1
    deliverPendingDeepLink(deepLinkSeq, attemptsLeft = 15)
  }

  private fun deliverPendingDeepLink(seq: Long, attemptsLeft: Int) {
    val url = pendingDeepLinkUrl ?: return
    if (seq != deepLinkSeq) return
    val webView = duduWebView
    if (webView == null) {
      if (attemptsLeft > 0) {
        mainHandler.postDelayed({ deliverPendingDeepLink(seq, attemptsLeft - 1) }, 220)
      }
      return
    }

    val quoted = JSONObject.quote(url)
    val js = buildString {
      append("(function(){try{")
      append("window.__DUDU_INITIAL_DEEP_LINK__=").append(quoted).append(";")
      append("window.__DUDU_PENDING_DEEP_LINK_SEQ__=").append(seq).append(";")
      append("if(window.__DUDU_DEEP_LINK_LISTENER_READY__){")
      append("window.__DUDU_DEEP_LINK_ACK_SEQ__=").append(seq).append(";")
      append("window.dispatchEvent(new CustomEvent('dudu:deep-link',{detail:").append(quoted).append("}));")
      append("return 'delivered';")
      append("}return 'pending';")
      append("}catch(_e){return 'error';}})()")
    }
    mainHandler.post {
      webView.evaluateJavascript(js) { result ->
        if (result?.contains("delivered") == true) {
          if (seq == deepLinkSeq) {
            pendingDeepLinkUrl = null
          }
        } else if (attemptsLeft > 0 && seq == deepLinkSeq) {
          mainHandler.postDelayed({ deliverPendingDeepLink(seq, attemptsLeft - 1) }, 220)
        }
      }
    }
  }

  private fun insetsToJson(snap: InsetsSnapshot): String {
    return JSONObject().apply {
      put("top", snap.topDp)
      put("bottom", snap.bottomDp)
      put("left", snap.leftDp)
      put("right", snap.rightDp)
      put("ime", snap.imeDp)
      put("imeVisible", snap.imeVisible)
    }.toString()
  }

  private fun collectLocalIpv4sJson(): String {
    val ips = LinkedHashSet<String>()
    try {
      val interfaces = NetworkInterface.getNetworkInterfaces()
      while (interfaces != null && interfaces.hasMoreElements()) {
        val nif = interfaces.nextElement()
        if (!nif.isUp || nif.isLoopback) continue
        val name = nif.name.orEmpty().lowercase()
        if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp")) {
          continue
        }
        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
            val hostAddr = addr.hostAddress?.trim().orEmpty()
            if (hostAddr.isNotEmpty() && !hostAddr.startsWith("127.") && !hostAddr.startsWith("169.254.")) {
              ips.add(hostAddr)
            }
          }
        }
      }
    } catch (_: Throwable) {
      // Ignore restricted interface enumeration errors
    }
    val arr = JSONArray()
    for (ip in ips) {
      arr.put(ip)
    }
    return arr.toString()
  }

  inner class DuduAndroidBridge {
    @JavascriptInterface
    fun getInsetsJson(): String = insetsToJson(currentInsets)

    @JavascriptInterface
    fun getLocalIpv4sJson(): String = collectLocalIpv4sJson()

    @JavascriptInterface
    fun setThemeMode(isLight: Boolean) {
      runOnUiThread {
        applySystemBarAppearance(isLight)
      }
    }

    @JavascriptInterface
    fun consumeInitialDeepLink(): String {
      val current = pendingDeepLinkUrl ?: return ""
      pendingDeepLinkUrl = null
      return current
    }
  }
}
