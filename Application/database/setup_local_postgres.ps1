# Photo Sorter on PostgreSQL installed on Windows itself, without Docker (saves about 1.5 GB of RAM:
# good for 4 GB PCs).
#
# Before: install PostgreSQL 16 from https://www.postgresql.org/download/windows/ (the installer asks
# for a password for the "postgres" admin user: remember it). Then, in PowerShell in Application\:
#
#     powershell -ExecutionPolicy Bypass -File database\setup_local_postgres.ps1
#     powershell -ExecutionPolicy Bypass -File database\setup_local_postgres.ps1 -RestoreFrom ..\Data\db-backups\auto-20261231-224208.dump
#
# What it does (it can run again: it never deletes anything):
#   1. finds psql (PATH, or C:\Program Files\PostgreSQL\<version>\bin)
#   2. makes the user and database named in .env (POSTGRES_USER, POSTGRES_DB) with POSTGRES_PASSWORD
#      from .env. The web app makes the tables itself (database\schema.sql) when it starts.
#   3. -RestoreFrom: puts a backup of the Docker database in (Data\db-backups\*.dump, made by
#      ai\backup_db.py or pg_dump -Fc). Only into an empty database.
#   4. lets PostgreSQL listen on this PC only (listen_addresses = 'localhost'), like the Docker setup
#      (restarts the PostgreSQL service for that; needs "Run as administrator" once, else it tells you).
# Afterwards .env needs POSTGRES_HOST=127.0.0.1 and POSTGRES_PORT=5432 (or your port). `npm start` then
# sees the database answering and does not start Docker.
# The admin password is asked here and only given to psql; nothing is written down.

param(
    [string]$RestoreFrom = "",
    [int]$Port = 0
)
$ErrorActionPreference = "Stop"
$app = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $app ".env"

# ---- settings from .env ----
$cfg = @{ POSTGRES_USER = "photo"; POSTGRES_DB = "photo_sorter"; POSTGRES_PASSWORD = ""; POSTGRES_PORT = "5432" }
if (Test-Path $envFile) {
    foreach ($line in Get-Content $envFile) {
        if ($line -match '^\s*(POSTGRES_[A-Z]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"', "'") }
    }
}
if ($Port -eq 0) { $Port = [int]$cfg.POSTGRES_PORT }
$user, $db, $password = $cfg.POSTGRES_USER, $cfg.POSTGRES_DB, $cfg.POSTGRES_PASSWORD
if (-not $password -or $password -eq "change_me") {
    throw "Set your own POSTGRES_PASSWORD in $envFile first (not 'change_me')."
}
if ($user -notmatch '^[a-z_][a-z0-9_]*$' -or $db -notmatch '^[a-z_][a-z0-9_]*$') {
    throw "POSTGRES_USER and POSTGRES_DB may only use a-z, 0-9 and _"
}

# ---- psql ----
$bin = $null
$psqlCmd = Get-Command psql -ErrorAction SilentlyContinue
if ($psqlCmd) { $bin = Split-Path -Parent $psqlCmd.Source }
else {
    $found = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\psql.exe" -ErrorAction SilentlyContinue |
        Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending | Select-Object -First 1
    if ($found) { $bin = $found.DirectoryName }
}
if (-not $bin) { throw "psql not found. Install PostgreSQL 16 first: https://www.postgresql.org/download/windows/" }
$psql = Join-Path $bin "psql.exe"
Write-Host "PostgreSQL tools: $bin"

$admin = Read-Host "Password of the PostgreSQL admin user 'postgres'" -AsSecureString
$env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($admin))

function Invoke-Admin([string]$sql, [string]$database = "postgres") {
    $out = & $psql -h 127.0.0.1 -p $Port -U postgres -d $database -v ON_ERROR_STOP=1 -At -c $sql
    if ($LASTEXITCODE -ne 0) { throw "psql failed: $sql" }
    return $out
}

try {
    # ---- 2. user and database ----
    $quoted = $password.Replace("'", "''")
    if (-not (Invoke-Admin "SELECT 1 FROM pg_roles WHERE rolname = '$user'")) {
        Invoke-Admin "CREATE ROLE $user LOGIN PASSWORD '$quoted'" | Out-Null
        Write-Host "User $user made"
    } else {
        Invoke-Admin "ALTER ROLE $user WITH LOGIN PASSWORD '$quoted'" | Out-Null
        Write-Host "User $user is there (password set to the one in .env)"
    }
    if (-not (Invoke-Admin "SELECT 1 FROM pg_database WHERE datname = '$db'")) {
        Invoke-Admin "CREATE DATABASE $db OWNER $user ENCODING 'UTF8' TEMPLATE template0" | Out-Null
        Write-Host "Database $db made"
    } else {
        Write-Host "Database $db is there"
    }

    # ---- 3. backup of the Docker database ----
    if ($RestoreFrom) {
        $dump = Resolve-Path $RestoreFrom
        $tables = Invoke-Admin "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'" $db
        if ([int]$tables -gt 0) { throw "Database $db already has tables: restore only into an empty database." }
        Write-Host "Restoring $dump ..."
        $env:PGPASSWORD = $password
        & (Join-Path $bin "pg_restore.exe") -h 127.0.0.1 -p $Port -U $user -d $db --no-owner --role=$user $dump
        if ($LASTEXITCODE -ne 0) { throw "pg_restore failed" }
        $photos = & $psql -h 127.0.0.1 -p $Port -U $user -d $db -At -c "SELECT count(*) FROM photos"
        Write-Host "Restored: $photos photos"
        $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($admin))
    }

    # ---- 4. this PC only ----
    $listen = Invoke-Admin "SHOW listen_addresses"
    if ($listen -ne "localhost") {
        Invoke-Admin "ALTER SYSTEM SET listen_addresses = 'localhost'" | Out-Null
        $service = Get-Service "postgresql*" -ErrorAction SilentlyContinue | Select-Object -First 1
        try {
            if (-not $service) { throw "no service" }
            Restart-Service $service.Name -ErrorAction Stop
            Write-Host "PostgreSQL now listens on this PC only (service $($service.Name) restarted)"
        } catch {
            Write-Host "Set: PostgreSQL will listen on this PC only after its service restarts (Services > postgresql > Restart, or restart the PC)."
        }
    } else {
        Write-Host "PostgreSQL listens on this PC only"
    }
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. In $envFile set:  POSTGRES_HOST=127.0.0.1  and  POSTGRES_PORT=$Port"
Write-Host "Then stop the Docker database (docker stop photo-sorter-db) and run: npm start"
