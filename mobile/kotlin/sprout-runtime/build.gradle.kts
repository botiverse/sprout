plugins {
    kotlin("multiplatform")
    id("com.android.library")
}

kotlin {
    jvm()
    androidTarget()
    iosArm64()
    iosSimulatorArm64()

    sourceSets {
        commonMain.dependencies {
            api(project(":sprout-protocol"))
            implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.1")
        }
    }
}

android {
    namespace = "build.raft.sprout.runtime"
    compileSdk = 36
    defaultConfig { minSdk = 26 }
    externalNativeBuild {
        cmake {
            path = file("../../../packages/quickjs-native/CMakeLists.txt")
        }
    }
}
