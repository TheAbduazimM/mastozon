# =============================================================================
# Сборка релизного архива MASTAZON для AlmaLinux.
#
#   pwsh -File scripts/build-release.ps1
#
# Результат: dist/mastazon-<version>-almalinux.tar.gz (+ .sha256)
# Внутри архива верхняя папка mastazon/, поэтому на сервере:
#   tar -xzf ... -C /var/www/mastazon --strip-components=1
#
# Исключается: .pgdata, node_modules, .env, dist, storage/media/*, логи.
# =============================================================================
[CmdletBinding()]
param(
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $pkg.version
$appName = 'mastazon'

if ([string]::IsNullOrWhiteSpace($OutDir)) { $OutDir = Join-Path $root 'dist' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$stage = Join-Path ([IO.Path]::GetTempPath()) ("$appName-release-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$stageApp = Join-Path $stage $appName
New-Item -ItemType Directory -Force -Path $stageApp | Out-Null

Write-Host "[build] staging -> $stageApp"

# robocopy: /E = все подкаталоги, /XD = исключить каталоги, /XF = исключить файлы
$excludeDirs = @(
    'node_modules', '.pgdata', '.git', '.idea', '.vscode', 'dist', '.cache', '.turbo', '__pycache__'
)
$excludeFiles = @('.env', '.env.local', '*.log', 'Thumbs.db', '.DS_Store')

$roboArgs = @(
    $root, $stageApp, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1',
    '/XD') + $excludeDirs + @('/XF') + $excludeFiles
& robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

# storage/media копируем пустым: медиа живёт на сервере, а не в архиве
$mediaRoot = Join-Path $stageApp 'storage/media'
if (Test-Path $mediaRoot) { Remove-Item -Recurse -Force $mediaRoot }
foreach ($sub in 'avatars', 'hls', 'images', 'uploads', 'videos') {
    $dir = Join-Path $mediaRoot $sub
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Set-Content -Path (Join-Path $dir '.gitkeep') -Value '' -NoNewline
}

# Гарантируем LF в текстовых файлах (bash/systemd/nginx/sql не терпят CRLF)
$textExt = @('.sh', '.service', '.conf', '.sql', '.md', '.js', '.mjs', '.css', '.html', '.json', '.yml', '.yaml', '.example', '.txt')
$fixed = 0
Get-ChildItem $stageApp -Recurse -File | ForEach-Object {
    if ($textExt -contains $_.Extension -or $_.Name -eq '.env.example' -or $_.Name -eq '.gitignore') {
        $text = [IO.File]::ReadAllText($_.FullName)
        if ($text.Contains("`r`n")) {
            [IO.File]::WriteAllText($_.FullName, $text.Replace("`r`n", "`n"))
            $fixed++
        }
    }
}
Write-Host "[build] CRLF -> LF: $fixed file(s)"

# Исполняемые биты в архиве (tar на Windows их не выставит — install.sh всё равно
# запускается через `bash deploy/install.sh`, поэтому это не критично)

$archive = Join-Path $OutDir ("$appName-$version-almalinux.tar.gz")
if (Test-Path $archive) { Remove-Item -Force $archive }

Write-Host "[build] tar -> $archive"
& tar -czf $archive -C $stage $appName
if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE" }

$hash = (Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant()
$sizeMb = [math]::Round((Get-Item $archive).Length / 1MB, 2)
Set-Content -Path "$archive.sha256" -Value ("$hash  " + (Split-Path $archive -Leaf)) -Encoding ascii

Remove-Item -Recurse -Force $stage

Write-Host ""
Write-Host "[build] done: $archive ($sizeMb MB)"
Write-Host "[build] sha256: $hash"
