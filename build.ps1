$ErrorActionPreference = 'Stop'
if ([System.Environment]::OSVersion.Platform -ne 'Win32NT' -or
    (rustc -vV) -notcontains 'host: x86_64-pc-windows-msvc') { throw 'Requires Windows x64 Rust MSVC' }
Push-Location "$PSScriptRoot\native"
try {
    cargo test --release --locked --target-dir target
    if ($LASTEXITCODE) { throw 'Rust tests failed' }
    cargo build --release --locked --target-dir target
    if ($LASTEXITCODE) { throw 'Rust build failed' }
    Copy-Item -LiteralPath '.\target\release\cocos_stage_bench.dll' -Destination "$PSScriptRoot\stage.node" -Force
    Copy-Item -LiteralPath '.\target\release\resources.exe' -Destination "$PSScriptRoot\resources.exe" -Force
} finally {
    Pop-Location
}
