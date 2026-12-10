# Add project specific ProGuard rules here.
# Keep JavaScript interfaces exposed to the Android WebView.
-keepattributes JavascriptInterface
-keepclassmembers class io.github.catundercar.dudu.** {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
