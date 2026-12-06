-keep class in.qrprintdesk.customer.MainActivity$AndroidPrintBridge { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn java.awt.**
-dontwarn javax.imageio.**
