plugins {
    kotlin("multiplatform")
    id("com.android.library")
}

kotlin {
    androidTarget()
    iosArm64()
    iosSimulatorArm64()

    sourceSets {
        commonMain.dependencies {
            api(project(":sprout-protocol"))
            api(project(":sprout-runtime"))
        }
        androidMain.dependencies {
            implementation("androidx.webkit:webkit:1.13.0")
        }
    }
}

android {
    namespace = "build.raft.sprout.webview"
    compileSdk = 36
    defaultConfig { minSdk = 26 }
}
