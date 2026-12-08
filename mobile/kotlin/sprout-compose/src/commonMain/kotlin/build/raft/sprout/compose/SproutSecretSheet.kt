package build.raft.sprout.compose

/**
 * Trusted-Native `<HostSecretInput>` SPI for Android & KMP.
 *
 * Security Invariants:
 * - Plaintext secrets NEVER enter QuickJS memory or WebView DOM.
 * - Android implementations MUST set `WindowManager.LayoutParams.FLAG_SECURE` on the
 *   bottom-sheet window (blocking screenshots and Recents thumbnails), optionally require
 *   `BiometricPrompt` / step-up 2FA, encrypt plaintext locally using P-256 ECDH-ES +
 *   HKDF-SHA256 + AES-256-GCM JWE, and return ONLY `{ submitted = true, keyHint = "••••xxxx" }`
 *   to the card runtime.
 */
data class HostSecretRequest(
    val nodeId: String,
    val fieldName: String,
    val label: String,
    val keyId: String?,
    val requireBiometric: Boolean = true,
)

data class HostSecretSealedReceipt(
    val submitted: Boolean,
    val keyHint: String,
    val jweCompact: String,
)

interface SproutSecretVaultHost {
    /**
     * Launches the host-owned `FLAG_SECURE` secure sheet and returns a sealed JWE receipt
     * (or `null` if cancelled by user).
     */
    fun openSecureSheet(
        request: HostSecretRequest,
        onResult: (HostSecretSealedReceipt?) -> Unit,
    )
}
