# package-for-devteam.ps1
# Generates the Word status report and bundles everything for the dev team
# Run from the rooman-erp folder:  .\package-for-devteam.ps1

Write-Host ""
Write-Host "=== Rooman ERP — Dev Team Package Builder ===" -ForegroundColor Cyan
Write-Host ""

# Step 1: Generate Word document
Write-Host "Step 1/3: Generating status document..." -ForegroundColor Yellow
node generate-status-doc.js
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Document generation failed." -ForegroundColor Red
    exit 1
}

# Step 2: Build file list for zip
Write-Host "Step 2/3: Collecting files..." -ForegroundColor Yellow
$timestamp = Get-Date -Format "yyyyMMdd"
$zipName   = "rooman-erp-devteam-package-$timestamp.zip"
$zipPath   = Join-Path $PSScriptRoot $zipName

$files = @(
    (Join-Path $PSScriptRoot "rooman-erp-status-report.docx"),
    (Join-Path $PSScriptRoot "DEPLOY.md"),
    (Join-Path $PSScriptRoot ".env.example"),
    (Join-Path $PSScriptRoot "package.json"),
    (Join-Path $PSScriptRoot "server.js"),
    (Join-Path $PSScriptRoot "database.js"),
    (Join-Path $PSScriptRoot "notifications.js")
)

# Include routes folder
$routeFiles = Get-ChildItem -Path (Join-Path $PSScriptRoot "routes") -Filter "*.js"
$middlewareFiles = Get-ChildItem -Path (Join-Path $PSScriptRoot "middleware") -Filter "*.js"
$allFiles = $files + $routeFiles.FullName + $middlewareFiles.FullName

# Step 3: Create zip
Write-Host "Step 3/3: Creating zip package..." -ForegroundColor Yellow

# Remove old zip if exists
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

# Create temp staging folder
$staging = Join-Path $env:TEMP "rooman-erp-package-$timestamp"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null
New-Item -ItemType Directory -Path (Join-Path $staging "routes") | Out-Null
New-Item -ItemType Directory -Path (Join-Path $staging "middleware") | Out-Null

# Copy root files
foreach ($f in $files) {
    if (Test-Path $f) {
        Copy-Item $f -Destination $staging
    } else {
        Write-Host "  Skipped (not found): $f" -ForegroundColor DarkYellow
    }
}

# Copy routes
foreach ($f in $routeFiles) {
    Copy-Item $f.FullName -Destination (Join-Path $staging "routes")
}

# Copy middleware
foreach ($f in $middlewareFiles) {
    Copy-Item $f.FullName -Destination (Join-Path $staging "middleware")
}

# Compress
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zipPath
Remove-Item $staging -Recurse -Force

Write-Host ""
Write-Host "SUCCESS!" -ForegroundColor Green
Write-Host ""
Write-Host "Package created:  $zipPath" -ForegroundColor Cyan
Write-Host ""
Write-Host "Contents:" -ForegroundColor White
Write-Host "  rooman-erp-status-report.docx  (technical status report)"
Write-Host "  DEPLOY.md                       (deployment guide)"
Write-Host "  .env.example                    (environment config template)"
Write-Host "  package.json                    (dependencies list)"
Write-Host "  server.js                       (app entry point)"
Write-Host "  database.js                     (schema + migrations)"
Write-Host "  notifications.js                (notification service)"
Write-Host "  routes/*.js                     (all API route files)"
Write-Host "  middleware/*.js                 (auth + audit middleware)"
Write-Host ""
Write-Host "Share this zip with the dev team." -ForegroundColor Cyan
Write-Host ""
