pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "sprout-mobile-kotlin"

include(
    ":sprout-protocol",
    ":sprout-runtime",
    ":sprout-webview",
    ":sprout-compose",
    ":sprout-playground-shared",
    ":sprout-playground-android",
)
