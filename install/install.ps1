# clai installer for Windows (PowerShell)
# Usage: irm https://downloads.clai.aniketpandey.website/install/install.ps1 | iex
#
# Downloads from the Cloudflare R2 mirror (fast global CDN) with automatic
# fallback to GitHub releases. Verifies the downloaded binary against the
# published SHA256 file (clai-bun-windows-<arch>.exe.sha256) fetched from
# GitHub releases before installing. Set CLAI_NO_MIRROR=1 to download
# straight from GitHub, CLAI_DOWNLOAD_BASE to point at a different mirror,
# or CLAI_SKIP_CHECKSUM=1 to bypass verification at your own risk.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$repo = if ($env:CLAI_REPO) { $env:CLAI_REPO } else { "pentoshi007/clai" }
$installDir = if ($env:CLAI_BIN_DIR) { $env:CLAI_BIN_DIR } else { "$env:LOCALAPPDATA\clai" }
if (-not $installDir -or [string]::IsNullOrWhiteSpace($installDir)) {
    $installDir = Join-Path $env:USERPROFILE '.clai\bin'
}
$skipChecksum = $env:CLAI_SKIP_CHECKSUM -eq "1"
$noMirror = $env:CLAI_NO_MIRROR -eq "1"
$mirrorBase = if ($env:CLAI_DOWNLOAD_BASE) { $env:CLAI_DOWNLOAD_BASE.Trim().TrimEnd('/') } else { "https://downloads.clai.aniketpandey.website" }

$machineArch = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')
$isArm64 = @($machineArch, $env:PROCESSOR_ARCHITEW6432, $env:PROCESSOR_ARCHITECTURE) -contains 'ARM64'
$arch = if ($isArm64 -or $env:PROCESSOR_IDENTIFIER -match '^ARM(v\d+|64)\b') { 'arm64' } else { 'x64' }
$name = "clai-bun-windows-${arch}.exe"
$sumName = "${name}.sha256"

$ghUrl = "https://github.com/${repo}/releases/latest/download/${name}"
$ghSumUrl = "https://github.com/${repo}/releases/latest/download/${sumName}"
$mirrorUrl = "${mirrorBase}/latest/${name}"
$mirrorSumUrl = "${mirrorBase}/latest/${sumName}"

$headers = @{
    "Cache-Control" = "no-cache, no-store"
    "Pragma" = "no-cache"
}

function Get-ClaiFile($primary, $fallback, $destination) {
    try {
        Invoke-WebRequest -Uri $primary -OutFile $destination -UseBasicParsing -Headers $headers
    } catch {
        if ($noMirror) { throw }
        Invoke-WebRequest -Uri $fallback -OutFile $destination -UseBasicParsing -Headers $headers
    }
}

function Get-ClaiChecksum($primary, $fallback) {
    Get-ClaiFile $primary $fallback $sumTmp
    $hash = (Get-Content -LiteralPath $sumTmp -TotalCount 1).Trim().Split()[0]
    if ($hash -notmatch '^[0-9a-fA-F]{64}$') { throw "Invalid checksum from $primary." }
    return $hash
}

function Get-ClaiExecutable($suffix, $destination) {
    if ($noMirror) {
        Get-ClaiFile "$ghUrl$suffix" $null $destination
    } else {
        Get-ClaiFile "$mirrorUrl$suffix" "$ghUrl$suffix" $destination
    }
}

function Get-ClaiDigest($path) {
    if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) {
        return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($path)
        try {
            return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "")
        } finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}

function Expand-ClaiDownload($archive, $destination) {
    $source = [IO.File]::OpenRead($archive)
    try {
        $gzip = [IO.Compression.GZipStream]::new($source, [IO.Compression.CompressionMode]::Decompress)
        try {
            $output = [IO.File]::Create($destination)
            try { $gzip.CopyTo($output) } finally { $output.Dispose() }
        } finally { $gzip.Dispose() }
    } finally { $source.Dispose() }
}

$work = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
$null = New-Item -ItemType Directory -Path $work
$tmp = Join-Path $work "clai.exe"
$sumTmp = Join-Path $work "checksum"
$archive = Join-Path $work "download.gz"
$dest = Join-Path $installDir "clai.exe"

try {
    Write-Host "Downloading clai for windows-${arch}..." -ForegroundColor Cyan
    if ($skipChecksum) {
        Get-ClaiExecutable "" $tmp
    } else {
        $expected = Get-ClaiChecksum $ghSumUrl $mirrorSumUrl
        try {
            $compressed = Get-ClaiChecksum "$ghUrl.gz.sha256" "$mirrorUrl.gz.sha256"
            Get-ClaiExecutable ".gz" $archive
            if ((Get-ClaiDigest $archive) -ne $compressed) {
                throw "Compressed download checksum mismatch."
            }
            Expand-ClaiDownload $archive $tmp
            if ((Get-ClaiDigest $tmp) -ne $expected) {
                throw "Expanded executable checksum mismatch."
            }
        } catch {
            Write-Host "Using the uncompressed executable..." -ForegroundColor Yellow
            Remove-Item -LiteralPath $archive, $tmp -Force -ErrorAction SilentlyContinue
            Get-ClaiExecutable "" $tmp
            if ((Get-ClaiDigest $tmp) -ne $expected) {
                throw "Checksum mismatch!"
            }
        }
        Write-Host "Checksum ok ($expected)" -ForegroundColor Green
    }
    if (-not (Test-Path -LiteralPath $installDir)) {
        $null = New-Item -ItemType Directory -Path $installDir -Force
    }
    Move-Item -LiteralPath $tmp -Destination $dest -Force
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

# Add to PATH if not already there
$currentPath = [Environment]::GetEnvironmentVariable("Path", "User")
$userEntries = @("$currentPath".Split(';') | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') })
if ($userEntries -notcontains $installDir.TrimEnd('\')) {
    $newPath = if ([string]::IsNullOrEmpty($currentPath)) { $installDir } else { "$($currentPath.TrimEnd(';'));$installDir" }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Write-Host "Added $installDir to your user PATH" -ForegroundColor Yellow
}
if (@($env:Path.Split(';') | ForEach-Object { $_.TrimEnd('\') }) -notcontains $installDir.TrimEnd('\')) {
    $env:Path = "$env:Path;$installDir"
}

# Verify the binary works
try {
    $verOutput = & $dest --version 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Host "  Verified: clai $verOutput" -ForegroundColor Green
    } else {
        Write-Host "  Warning: clai installed but --version returned exit code $LASTEXITCODE" -ForegroundColor Yellow
        Write-Host "  This may resolve after restarting your terminal." -ForegroundColor Gray
    }
} catch {
    Write-Host "  Warning: Could not verify installation: $_" -ForegroundColor Yellow
    Write-Host "  Restart your terminal and try: clai --version" -ForegroundColor Gray
}

Write-Host ""
Write-Host "Installed clai to $dest" -ForegroundColor Green
Write-Host "  Run 'clai' to get started (new terminals pick up the PATH change automatically)." -ForegroundColor Gray
Write-Host "  For help: clai --help  |  Diagnostics: clai doctor" -ForegroundColor Gray
