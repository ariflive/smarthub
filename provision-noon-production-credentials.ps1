# Run in Windows PowerShell as the user who runs SmartHub.
param([ValidateSet('ae', 'sa')][string]$Country = 'ae')

$ErrorActionPreference = 'Stop'

if (-not $env:LOCALAPPDATA -or -not [IO.Path]::IsPathRooted($env:LOCALAPPDATA)) {
    throw 'LocalAppData is unavailable.'
}

$directory = Join-Path $env:LOCALAPPDATA 'SmartHub'
$filename = if ($Country -eq 'sa') { 'noon-ksa-credentials.dpapi' } else { 'noon-credentials.dpapi' }
$destination = Join-Path $directory $filename
if (Test-Path -LiteralPath $destination) {
    throw 'Noon Production credentials already exist. The existing file was left in place.'
}

$source = Read-Host 'Path to your downloaded Noon credentials JSON'
try {
    $json = Get-Content -LiteralPath $source -Raw -Encoding UTF8
    $credentials = ConvertFrom-Json -InputObject $json
} catch {
    throw 'Could not read a valid Noon credentials JSON file.'
}

foreach ($field in 'key_id', 'project_code', 'private_key') {
    if ($credentials.$field -isnot [string] -or [string]::IsNullOrWhiteSpace($credentials.$field)) {
        throw "Noon credentials JSON requires a non-empty string field named $field."
    }
}

$secret = ConvertTo-SecureString -String $json -AsPlainText -Force
$json = $null
$credentials = $null
try {
    # With no explicit key, Windows uses DPAPI for the current user.
    $encrypted = ConvertFrom-SecureString -SecureString $secret
} catch {
    throw 'Windows DPAPI could not encrypt the Noon Production credentials.'
} finally {
    $secret.Dispose()
}

New-Item -ItemType Directory -Path $directory -Force | Out-Null
$temporaryPath = Join-Path $directory ([Guid]::NewGuid().ToString('N') + '.tmp')
try {
    [IO.File]::WriteAllText($temporaryPath, $encrypted, [Text.Encoding]::ASCII)
    # File.Move fails if another process has already created the destination.
    [IO.File]::Move($temporaryPath, $destination)
} catch {
    if (Test-Path -LiteralPath $destination) {
        throw 'Noon Production credentials already exist. The existing file was left in place.'
    }
    throw 'Could not save the encrypted Noon Production credentials.'
} finally {
    [IO.File]::Delete($temporaryPath)
}

Write-Host "Noon Production credentials saved securely for the current Windows user."
