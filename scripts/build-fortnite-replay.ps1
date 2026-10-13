# Compila el helper gc-fortnite-replay (lee las repeticiones de Fortnite para los clips automáticos)
# y deja resources/gc-fortnite-replay.exe, que viaja como extraResources y se firma con el resto.
#
# A diferencia de los otros helpers, este necesita el SDK de .NET 10: FortniteReplayReader (MIT), la
# librería que mantiene el formato de las repeticiones al día, solo se publica para net10.0 desde su
# versión 3.0. El USUARIO no necesita nada: se publica autocontenido, en un solo .exe.
#
# Recortado (PublishTrimmed, TrimMode=partial: solo se recorta el framework, no la librería, que usa
# reflexión): 11,5 MB frente a 37,8 MB sin recortar. Verificado el 2026-10-13: las dos variantes dan
# una salida idéntica byte a byte en las 100 repeticiones del PC del owner.

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$proj     = Join-Path $repoRoot "native\gc-fortnite-replay\gc-fortnite-replay.csproj"
$outDir   = Join-Path $repoRoot "resources"
$pubDir   = Join-Path $repoRoot "build\fortnite-replay-publish"

if (-not (Test-Path $proj)) { Write-Error "No existe el proyecto: $proj" }
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

$sdks = & dotnet --list-sdks 2>$null
if (-not ($sdks | Where-Object { $_ -match '^10\.' })) {
    Write-Error "Falta el SDK de .NET 10 (winget install Microsoft.DotNet.SDK.10). Sin el, gc-fortnite-replay no se puede compilar y los clips automáticos de Fortnite no funcionarían en el paquete."
}

$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"
& dotnet publish $proj -c Release -o $pubDir -p:PublishTrimmed=true -p:TrimMode=partial
if ($LASTEXITCODE -ne 0) { Write-Error "dotnet publish falló ($LASTEXITCODE)" }

Copy-Item (Join-Path $pubDir "gc-fortnite-replay.exe") (Join-Path $outDir "gc-fortnite-replay.exe") -Force
Write-Host "OK: resources\gc-fortnite-replay.exe"
