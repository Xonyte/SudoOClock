plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "local.sudoclock"
    compileSdk = 37
    defaultConfig {
        applicationId = "local.sudoclock"
        minSdk = 30 // Wear OS 3
        targetSdk = 37 // required by Wear Widgets
        versionCode = 9
        versionName = "1.8"
    }
    // To sign alike on several computers: copy ~/.android/debug.keystore from one of them to watch/ on the others.
    signingConfigs.getByName("debug") {
        rootProject.file("debug.keystore").takeIf { it.exists() }?.let { storeFile = it }
    }
    buildTypes {
        release {
            // Personal sideload: the local debug key is enough, no store involved.
            signingConfig = signingConfigs.getByName("debug")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true }
}

dependencies {
    implementation("androidx.wear.compose:compose-material3:1.7.2")
    implementation("androidx.wear.compose:compose-foundation:1.7.2")
    implementation("androidx.wear.compose:compose-navigation:1.7.2")
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.core:core-ktx:1.20.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.wear:wear-input:1.2.0")
    implementation("androidx.wear:wear-ongoing:1.1.1")
}
