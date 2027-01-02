# Builds the DMV Transit Android app: android\app-release-signed.apk (to install on a phone)
# and android\app-release-bundle.aab (for Google Play). Asks for the signing key's password
# twice (the key store and the key share one password).
$env:NoDefaultCurrentDirectoryInExePath = ''   # lets Bubblewrap run gradlew.bat from android\
Set-Location (Join-Path $PSScriptRoot '..\..\android')
bubblewrap build --signingKeyPath="$env:USERPROFILE\.android-keys\dmvtransit.keystore"
