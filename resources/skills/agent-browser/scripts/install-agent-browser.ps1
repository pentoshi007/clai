$ErrorActionPreference = 'Stop'
$version = '0.45.1'
$expected = '9361e7f87a51203a4b6f3c896e91620d34bcca7170650b67d1b64a5c5fbac590'
$dir = Join-Path $HOME '.local\bin'
$binary = Join-Path $dir 'agent-browser.exe'
$data = Join-Path $HOME '.agent-browser\skill-data'
$existing = Get-Command agent-browser -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($existing) {
    $existing.Source
    return
}
if (Test-Path -LiteralPath $binary) {
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Refusing to replace $binary" }
    $binary
    return
}
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -notin 'AMD64','ARM64') { throw 'agent-browser requires Windows x64 or ARM64 with x64 emulation.' }
$tar = Get-Command tar.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$stage = Join-Path $dir ('.agent-browser.' + [guid]::NewGuid().ToString('N'))
$archive = Join-Path $stage 'cli.tgz'
function Expand-VerifiedArchive($url, $digest, $entry) {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 120 -MaximumRedirection 0
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digest) {
        throw 'agent-browser archive SHA-256 mismatch; not installing.'
    }
    & $tar.Source -xzf $archive -C $stage $entry
    if ($LASTEXITCODE -ne 0) { throw 'Could not unpack agent-browser.' }
}

[System.IO.Directory]::CreateDirectory($stage) | Out-Null
try {
    $url = "https://registry.npmjs.org/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-$version.tgz"
    Expand-VerifiedArchive $url $expected 'package/bin/agent-browser.exe'
    $source = Join-Path $stage 'package\bin\agent-browser.exe'
    $reported = & $source --version
    if ($LASTEXITCODE -ne 0 -or $reported -ne "agent-browser $version") { throw 'agent-browser failed its version check.' }
    if (-not (Test-Path -LiteralPath $data)) {
        $url = "https://registry.npmjs.org/agent-browser/-/agent-browser-$version.tgz"
        $digest = 'a53242fcac9709ea795726da14d622a2dcdd11a7aa7c82749ce16511ce430526'
        Expand-VerifiedArchive $url $digest 'package/skill-data/core'
        [System.IO.Directory]::CreateDirectory((Split-Path $data)) | Out-Null
        [System.IO.Directory]::Move((Join-Path $stage 'package\skill-data'), $data)
    }
    [System.IO.File]::Move($source, $binary)
    $binary
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
