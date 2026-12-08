plugins {
    kotlin("multiplatform") version "2.1.20" apply false
    kotlin("plugin.serialization") version "2.1.20" apply false
    id("com.android.library") version "8.9.1" apply false
    id("org.jetbrains.compose") version "1.8.0" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.1.20" apply false
}

allprojects {
    group = "build.raft.sprout"
    version = "2.0.0-SNAPSHOT"
}
