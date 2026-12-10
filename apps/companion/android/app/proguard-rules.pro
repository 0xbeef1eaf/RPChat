# Keep gomobile-generated userspace Tailnet (rp_tsnet.aar) bindings invoked via reflection from TailnetChannel.kt.
-keep class app.rpchat.rptsnet.** { *; }
-keep class rptsnet.** { *; }
-keep class go.** { *; }
-dontwarn go.**
