# =============================================================================
# R8 / ProGuard rules — AirFerry Android receiver
#
# Release builds run R8 (isMinifyEnabled + isShrinkResources). These rules keep
# the JNI boundary and reflection-sensitive classes intact. Most framework
# deps (Compose / CameraX / androidx) ship their own consumer rules, so only
# the app-specific reflection / native surfaces are kept here.
# =============================================================================

# --- JNI native method signatures -------------------------------------------
# R8 must NOT rename native methods, or the C/C++ side (libtransfer_engine.so,
# libairferry_zxing.so) cannot bind them. `-keepclasseswithmembernames` keeps
# the class AND the method *names* while still allowing obfuscation of
# everything else (bodies, non-native members, shrinking within reason).
-keepclasseswithmembernames class * {
    native <methods>;
}

# --- App JNI bridge classes -------------------------------------------------
# Keep the whole bridge objects (Kotlin `object` singletons). R8 could prune
# these if it believes they are unreferenced; they are loaded via
# System.loadLibrary + external funs, so pin the class + method names.
# This is the ONLY package that needs a blanket keep: every other app class
# (com.airferry.app.scan.*, ui.*, send.*) is reached through ordinary Kotlin
# call graphs from the manifest-declared entry points, so R8 can shrink and
# rename them freely. The former blanket `-keep class com.airferry.app.scan.**`
# was over-broad and disabled shrinking for ~20 pure-Kotlin classes.
-keep class com.airferry.app.nativelib.** { *; }

# NOTE: the former `-keep class org.json.** { *; }` was removed. The app no
# longer bundles org.json (it is test-only now); the Android framework
# provides org.json at runtime and framework classes are never shrunk, so the
# rule was dead weight.

# --- Remove debug logging from release (optional cleanliness) ---------------
-assumenosideeffects class android.util.Log {
    public static int d(...);
    public static int v(...);
}