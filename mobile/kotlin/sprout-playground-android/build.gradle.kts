plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "build.raft.sprout.playground"
    compileSdk = 37

    defaultConfig {
        applicationId = "build.raft.sprout.playground"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "2.0.0-playground"
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation(project(":sprout-playground-shared"))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.core.ktx)
    implementation(libs.cmp.runtime)
    implementation(libs.cmp.ui)
    implementation(libs.kotlinx.serialization.json)
}
