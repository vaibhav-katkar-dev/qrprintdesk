-keep class in.qrprintdesk.customer.MainActivity$AndroidPrintBridge { *; }
-keep class in.qrprintdesk.customer.ReceiptFileProvider { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn java.awt.**
-dontwarn javax.imageio.**
