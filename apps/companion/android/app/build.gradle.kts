import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Release signing. CI writes android/key.properties from the repository secrets (see
// .github/workflows/companion.yml); it is never committed. Without it (local builds, pull
// requests from forks) the release build is signed with the debug key and cannot update an
// installed release.
val keyProperties = Properties().apply {
    val f = rootProject.file("key.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val hasReleaseKey = keyProperties.getProperty("storeFile") != null

android {
    namespace = "app.rpchat.companion"
    // androidx.core 1.19 (pulled in by the plugins) needs 37.
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        // flutter_local_notifications needs java.time on older Androids.
        isCoreLibraryDesugaringEnabled = true
    }

    defaultConfig {
        applicationId = "app.rpchat.companion"
        // 26: adaptive icons only, and notification channels everywhere.
        minSdk = 26
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasReleaseKey) {
            create("release") {
                storeFile = file(keyProperties.getProperty("storeFile"))
                storePassword = keyProperties.getProperty("storePassword")
                keyAlias = keyProperties.getProperty("keyAlias")
                keyPassword = keyProperties.getProperty("keyPassword")
                storeType = keyProperties.getProperty("storeType") ?: "PKCS12"
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (hasReleaseKey) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    // The release-only "lint vital" pass crashes inside AGP's own lint while it parses a plugin's
    // Javadoc (camera_android_camerax: NoSuchMethodError in JavaDocParser), failing the release
    // build for a reason that is not ours. Our Dart is checked by `flutter analyze` in CI.
    lint {
        checkReleaseBuilds = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

dependencies {
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")
    // Optional app-local userspace Tailnet (built from native/rp-tsnet-mobile via build-mobile.sh).
    implementation(fileTree(mapOf("dir" to "libs", "include" to listOf("*.aar"))))
    // GeofencingClient for real OS geofences (GeofenceChannel.kt) and Activity Recognition
    // transitions (driving detection, SensorsChannel.kt); the same library geolocator uses.
    implementation("com.google.android.gms:play-services-location:21.3.0")
}

flutter {
    source = "../.."
}
