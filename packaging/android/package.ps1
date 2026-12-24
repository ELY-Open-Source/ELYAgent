param(
    [string]$Version = "",
    [string]$OutDir = "",
    [string]$Keystore = ""
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$NshJson = Get-Content (Join-Path $Root "app\nsh.json") -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = $NshJson.version
}
$Version = $Version.TrimStart("v")
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $Root "dist"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$Ts = Join-Path $Root "app\ext\ely-tailscale"
$Lib = Join-Path $Ts "prebuilt\android\libtailscale.aar"
$Sources = @("$Ts\go\ely_bridge.go", "$Ts\go\ely_android.go", "$Root\scripts\build-libtailscale.sh")
if (-not (Test-Path $Lib) -or (Get-Item $Sources | Where-Object LastWriteTime -gt (Get-Item $Lib).LastWriteTime)) {
    throw "$Lib is missing or older than its sources; run bash scripts/build-libtailscale.sh android first"
}

$Args = @("package", "--target", "android", "--app-version", $Version)
if (-not [string]::IsNullOrWhiteSpace($Keystore)) {
    $Args += @("--keystore", $Keystore)
} elseif ($env:ELY_ANDROID_KEYSTORE -and (Test-Path $env:ELY_ANDROID_KEYSTORE)) {
    $Args += @("--keystore", $env:ELY_ANDROID_KEYSTORE)
}
$Args += "."

Write-Host "Packaging Ely $Version for Android..."
Push-Location (Join-Path $Root "app")
try {
    & nsh @Args
    if ($LASTEXITCODE -ne 0) { throw "nsh package --target android failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
}

$ApkSrc = Join-Path $Root "app\.nsh\out\Ely.apk"
if (-not (Test-Path $ApkSrc)) { throw "APK missing at $ApkSrc" }

$ApkOut = Join-Path $OutDir "Ely-$Version-android.apk"
Copy-Item -Force $ApkSrc $ApkOut
Write-Host "Created Android APK: $ApkOut"
Get-Item $ApkOut | Select-Object Name, Length, FullName
