plugins {
    kotlin("multiplatform") version "2.4.21" apply false
    kotlin("jvm") version "2.4.21" apply false
    kotlin("plugin.serialization") version "2.4.21" apply false
    kotlin("plugin.compose") version "2.4.21" apply false
    id("org.jetbrains.compose") version "1.8.2" apply false
    id("com.android.library") version "8.13.2" apply false
}

allprojects {
    group = "build.raft.sprout"
    version = "0.1.0-SNAPSHOT"
}
