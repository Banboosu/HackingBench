param(
    [string]$GameDirectory = (Join-Path $PSScriptRoot '..\runtime\game'),
    [string]$BridgePath = ''
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($BridgePath)) {
    $BridgePath = Join-Path $GameDirectory 'BepInEx\plugins\HnpfMcpBridge.dll'
}
$gameRoot = (Resolve-Path $GameDirectory).Path
$bridgeFile = (Resolve-Path $BridgePath).Path
if ([Environment]::Is64BitProcess) {
    & "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -GameDirectory $gameRoot -BridgePath $bridgeFile
    exit $LASTEXITCODE
}

# Native regression using a temporary assembly fixture. Suppress ONLY the
# copied game's module initializer (BepInEx bootstrap), then allocate OS/Terminal
# without constructors and invoke the real bridge TerminalRead + TermLog logic.
# Production binaries, game config, pipes and the active run are never touched.
$fixture = Join-Path $PSScriptRoot ('..\runtime\terminal-reader-check\' + [Guid]::NewGuid().ToString('N'))
$fixture = [IO.Path]::GetFullPath($fixture)
[IO.Directory]::CreateDirectory($fixture) | Out-Null
Add-Type -Path (Join-Path $gameRoot 'BepInEx\core\Mono.Cecil.dll')
$resolve = [System.ResolveEventHandler] {
    param($sender, $eventArgs)
    $name = ([Reflection.AssemblyName]::new($eventArgs.Name)).Name + '.dll'
    foreach ($dir in @($gameRoot, (Join-Path $gameRoot 'BepInEx\core'), (Join-Path $gameRoot 'BepInEx\plugins'), [IO.Path]::GetDirectoryName($bridgeFile))) {
        $file = Join-Path $dir $name
        if (Test-Path $file) { return [Reflection.Assembly]::LoadFrom($file) }
    }
    return $null
}
[AppDomain]::CurrentDomain.add_AssemblyResolve($resolve)
try {
    $copy = [Mono.Cecil.AssemblyDefinition]::ReadAssembly((Join-Path $gameRoot 'Hacknet.exe'))
    try {
        $moduleInit = $copy.MainModule.Types | Where-Object { $_.Name -eq '<Module>' } | ForEach-Object { $_.Methods } | Where-Object { $_.Name -eq '.cctor' } | Select-Object -First 1
        if ($moduleInit) {
            $moduleInit.Body.Instructions.Clear()
            $moduleInit.Body.ExceptionHandlers.Clear()
            $moduleInit.Body.Instructions.Add([Mono.Cecil.Cil.Instruction]::Create([Mono.Cecil.Cil.OpCodes]::Ret))
        }
        $copy.Write((Join-Path $fixture 'Hacknet.exe'))
    } finally { $copy.Dispose() }
    $game = [Reflection.Assembly]::LoadFrom((Join-Path $fixture 'Hacknet.exe'))
    $bridge = [Reflection.Assembly]::LoadFrom($bridgeFile)
    $osType = $game.GetType('Hacknet.OS', $true)
    $terminalType = $game.GetType('Hacknet.Terminal', $true)
    $historyField = $terminalType.GetField('history', [Reflection.BindingFlags]'Public, Instance')
    if (-not $historyField -or -not $historyField.IsPublic) { throw 'Terminal.history must be a public instance field.' }

    $os = [Runtime.Serialization.FormatterServices]::GetUninitializedObject($osType)
    $terminal = [Runtime.Serialization.FormatterServices]::GetUninitializedObject($terminalType)
    $history = [Collections.Generic.List[string]]::new()
    for ($i = 0; $i -lt 100; $i++) { $history.Add("fixture row $i") }
    $historyField.SetValue($terminal, $history)
    $osType.GetField('terminal', [Reflection.BindingFlags]'Public, Instance').SetValue($os, $terminal)

    $reader = $bridge.GetType('HnpfMcpBridge.BenchMethods', $true).GetMethod('TerminalRead', [Reflection.BindingFlags]'Static, Public')
    if (-not $reader) { throw 'BenchMethods.TerminalRead not found on compiled bridge.' }

    $full = $reader.Invoke($null, [object[]]@($os, $null, 120))
    if ($full['total'] -ne 100 -or $full['lines'].Count -ne 100) {
        throw "Full terminal history lost: expected total/count=100/100, got $($full['total'])/$($full['lines'].Count)."
    }
    $tail = $reader.Invoke($null, [object[]]@($os, $null, 15))
    if ($tail['total'] -ne 100 -or $tail['lines'].Count -ne 15 -or $tail['lines'][0] -ne 'fixture row 85' -or $tail['lines'][14] -ne 'fixture row 99') {
        throw 'Terminal tail is not the latest 15 rows with the full total.'
    }
    $history[99] = 'fixture row 99 appended'
    $changed = $reader.Invoke($null, [object[]]@($os, $null, 15))
    if ($changed['lines'][14] -ne 'fixture row 99 appended' -or $tail['lines'][14] -ne 'fixture row 99') {
        throw 'In-place writes or independent snapshots are broken.'
    }

    # Sequenced cursor delta + clearEpoch / cleared on reset.
    $cursor = [long]$changed['nextSeq']
    $epoch = [long]$changed['clearEpoch']
    $history.Add('after cursor line')
    $delta = $reader.Invoke($null, [object[]]@($os, $cursor, 120))
    if ($delta['lines'] -notcontains 'after cursor line') { throw 'Sequenced cursor delta missed appended row.' }

    $log = $bridge.GetType('HnpfMcpBridge.BenchRuntime', $true).GetField('Log', [Reflection.BindingFlags]'Static, Public').GetValue($null)
    $log.GetType().GetMethod('NotifyReset').Invoke($log, $null)
    $history.Clear()
    $history.Add('post-reset row')
    $afterReset = $reader.Invoke($null, [object[]]@($os, $cursor, 120))
    if ($afterReset['clearEpoch'] -eq $epoch -or $afterReset['cleared'] -ne $true -or $afterReset['lines'] -notcontains 'post-reset row') {
        throw 'TermLog clearEpoch/cleared tracking failed on reset.'
    }

    $history.Clear()
    $empty = $reader.Invoke($null, [object[]]@($os, $null, 120))
    if ($empty['total'] -ne 0 -or $empty['lines'].Count -ne 0) { throw 'Terminal clear was not observed.' }
    'PASS: actual bridge TerminalRead + TermLog with game Terminal fixture: public history field, full 100-row history, latest tail, in-place writes, cursor delta, clearEpoch reset, independent snapshots. No game launched.'
} catch {
    throw $_.Exception.ToString()
} finally {
    [AppDomain]::CurrentDomain.remove_AssemblyResolve($resolve)
    # Loaded assemblies remain locked until this short-lived utility exits.
}
