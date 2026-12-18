# Provisions Amazon SP-API Production UAE credentials for the current Windows account.
#
# Encrypts with DPAPI (CurrentUser) and writes ONLY to:
#   %LOCALAPPDATA%\SmartHub\amazon-credentials.dpapi
#
# Secrets are read via secure prompts (never echoed), held in memory only while
# building the JSON, and written to disk as DPAPI ciphertext. Nothing is logged
# or displayed. Sandbox credentials are never touched. No API requests are made
# and live reads are not enabled.
#
# Refuses to overwrite an existing credential file.

$ErrorActionPreference = 'Stop'
$script:secrets = @()  # plaintext handles to zero after use

$configDir = Join-Path $env:LOCALAPPDATA 'SmartHub'
$credPath = Join-Path $configDir 'amazon-credentials.dpapi'

if (Test-Path -LiteralPath $credPath) {
    Write-Error "Refusing to overwrite existing credential file: $credPath"
    exit 1
}

if (-not (Test-Path -LiteralPath $configDir)) {
    New-Item -ItemType Directory -Path $configDir -Force | Out-Null
}

# Read each secret securely (input is never echoed to the console).
$clientIdSec = Read-Host -AsSecureString -Prompt 'Amazon Production Client ID'
$clientSecretSec = Read-Host -AsSecureString -Prompt 'Amazon Production Client Secret'
$refreshTokenSec = Read-Host -AsSecureString -Prompt 'Amazon Production Refresh Token'
$sellerIdSec = Read-Host -AsSecureString -Prompt 'Amazon Seller ID'
$projectCodeSec = Read-Host -AsSecureString -Prompt 'SmartHub Project Code'

function ConvertTo-PlainText {
    param([System.Security.SecureString]$SecureString)
    $ptr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureString)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}

# Extract plaintext in memory only (never written to stdout/stderr/logs).
$clientId = ConvertTo-PlainText $clientIdSec
$clientSecret = ConvertTo-PlainText $clientSecretSec
$refreshToken = ConvertTo-PlainText $refreshTokenSec
$sellerId = ConvertTo-PlainText $sellerIdSec
$projectCode = ConvertTo-PlainText $projectCodeSec

if ([string]::IsNullOrEmpty($clientId) -or
    [string]::IsNullOrEmpty($clientSecret) -or
    [string]::IsNullOrEmpty($refreshToken) -or
    [string]::IsNullOrEmpty($sellerId) -or
    [string]::IsNullOrEmpty($projectCode)) {
    Write-Error 'Client ID, client secret, refresh token, seller ID, and project code must all be non-empty.'
    exit 1
}

# Build the credential JSON in memory only.
$credentialJson = @{
    client_id     = $clientId
    client_secret = $clientSecret
    refresh_token = $refreshToken
    seller_id     = $sellerId
    project_code  = $projectCode
} | ConvertTo-Json -Depth 3

# Encrypt with DPAPI CurrentUser and persist as ciphertext.
$secJson = ConvertTo-SecureString -String $credentialJson -AsPlainText -Force
$encrypted = ConvertFrom-SecureString $secJson

[System.IO.File]::WriteAllText($credPath, $encrypted)

# Release in-memory plaintext references.
$clientId = $null
$clientSecret = $null
$refreshToken = $null
$sellerId = $null
$projectCode = $null
$clientIdSec = $null
$clientSecretSec = $null
$refreshTokenSec = $null
$sellerIdSec = $null
$projectCodeSec = $null
$secJson = $null

Write-Host "Production credentials saved securely for the current Windows user."
Write-Host "No secrets were displayed or logged. Do not commit this file to Git."
