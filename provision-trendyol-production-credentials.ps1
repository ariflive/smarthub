# Run as the Windows account that runs SmartHub.
$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT' -or -not $env:LOCALAPPDATA -or
    -not [IO.Path]::IsPathRooted($env:LOCALAPPDATA)) {
    throw 'Windows LocalAppData is required for Trendyol DPAPI provisioning.'
}

$directory = Join-Path $env:LOCALAPPDATA 'SmartHub'
$destination = Join-Path $directory 'trendyol-credentials.dpapi'
if (Test-Path -LiteralPath $destination) {
    throw 'Trendyol credentials already exist. Move the encrypted file aside before provisioning replacements.'
}

function Read-TrendyolSecret([string]$Prompt) {
    $secure = Read-Host -Prompt $Prompt -AsSecureString
    $pointer = [IntPtr]::Zero
    try {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    } finally {
        if ($pointer -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
        }
        $secure.Dispose()
    }
}

$sellerId = $apiKey = $apiSecret = $json = $secureJson = $temporary = $null
try {
    $sellerId = Read-TrendyolSecret 'Trendyol Production seller ID'
    $apiKey = Read-TrendyolSecret 'Trendyol Production API key'
    $apiSecret = Read-TrendyolSecret 'Trendyol Production API secret'
    if ($sellerId -notmatch '^[1-9][0-9]{0,14}$' -or
        [string]::IsNullOrWhiteSpace($apiKey) -or [string]::IsNullOrWhiteSpace($apiSecret) -or
        $apiKey -match '[:\x00-\x1F\x7F]' -or $apiSecret -match '[\x00-\x1F\x7F]') {
        throw 'Enter a valid API key and API secret from the Trendyol seller panel.'
    }

    $json = @{
        seller_id = $sellerId
        api_key = $apiKey
        api_secret = $apiSecret
        environment = 'production'
    } | ConvertTo-Json -Compress
    $secureJson = ConvertTo-SecureString -String $json -AsPlainText -Force
    $encrypted = ConvertFrom-SecureString -SecureString $secureJson

    [IO.Directory]::CreateDirectory($directory) | Out-Null
    $temporary = Join-Path $directory ('trendyol-' + [guid]::NewGuid() + '.dpapi')
    [IO.File]::WriteAllText($temporary, $encrypted)
    [IO.File]::Move($temporary, $destination)
    $temporary = $null
} finally {
    $sellerId = $apiKey = $apiSecret = $json = $null
    if ($secureJson) { $secureJson.Dispose() }
    if ($temporary) { [IO.File]::Delete($temporary) }
}

Write-Host "Trendyol Production credentials saved securely for the current Windows user."
