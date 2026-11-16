plugins {
    kotlin("jvm")
    kotlin("plugin.serialization")
}

dependencies {
    api(project(":sprout-protocol"))
    implementation("io.github.dokar3:quickjs-kt:1.0.18")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")

    testImplementation(kotlin("test"))
}

val compilerDistFile = rootProject.projectDir.resolve("../packages/compiler/dist/compiler.iife.js")
val guestRuntimeDistFile = rootProject.projectDir.resolve("../packages/runtime/dist/guest-runtime.js")
val guestManifestDistFile = rootProject.projectDir.resolve("../packages/runtime/dist/guest-runtime.manifest.json")

tasks.processResources {
    inputs.files(compilerDistFile, guestRuntimeDistFile, guestManifestDistFile)
    doFirst {
        val missing = listOf(compilerDistFile, guestRuntimeDistFile, guestManifestDistFile).filter { !it.isFile }
        if (missing.isNotEmpty()) {
            throw GradleException(
                "Missing canonical JS build artifacts: ${missing.joinToString { it.path }}. " +
                    "Run 'pnpm --filter @genui/compiler --filter @genui/runtime run build' from repo root first.",
            )
        }
    }
    from(compilerDistFile) {
        into("sprout")
    }
    from(guestRuntimeDistFile) {
        into("sprout")
    }
    from(guestManifestDistFile) {
        into("sprout")
    }
}
