pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "sprout-kotlin"

include(":sprout-protocol")
include(":sprout-runtime-kotlin")
include(":sprout-renderer-compose")
