// For GitHub's Android jobs only (gradle-ci.sh passes it): fetch Maven
// Central's files from Google's copy of it, with Central itself last.
// On 1 Dec 2026 Central answered GitHub's runners with HTTP 429 (rate
// limited) and with 404s for files it has (kotlin-stdlib, guava, the
// Kotlin plugin), on three runs in a row, and no retry got through. A 429
// stops Gradle rather than sending it on to the next repository, so the
// mirror has to be asked first. settings.gradle.kts stays as it is, so
// F-Droid's build from source uses only the usual repositories.
val centralMirror = "https://maven-central.storage-download.googleapis.com/maven2/"

fun RepositoryHandler.mirrorBeforeCentral() {
    val mirror = maven {
        name = "MavenCentralMirror"
        url = uri(centralMirror)
    }
    remove(mirror)
    // mavenCentral() is named MavenRepo. The mirror takes its place and
    // Central goes last, after the plugin portal too: a 429 from Central
    // stops the search, so nothing after it would ever be asked.
    val central = firstOrNull { it.name == "MavenRepo" }
    if (central == null) {
        add(0, mirror)
        return
    }
    add(indexOf(central), mirror)
    remove(central)
    add(central)
}

settingsEvaluated {
    pluginManagement.repositories.mirrorBeforeCentral()
    dependencyResolutionManagement.repositories.mirrorBeforeCentral()
}
