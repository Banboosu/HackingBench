param(
    [string]$GameDirectory = (Join-Path $PSScriptRoot '..\runtime\game'),
    [string]$BridgePath = ''
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($BridgePath)) {
    $BridgePath = Join-Path $GameDirectory 'BepInEx\plugins\HnpfMcpBridge.dll'
}
# Offline IL contract test; no game launch, config/save writes, or pipe access.
Add-Type -Path (Join-Path $GameDirectory 'BepInEx\core\Mono.Cecil.dll')
$game = [Mono.Cecil.AssemblyDefinition]::ReadAssembly((Join-Path $GameDirectory 'Hacknet.exe'))
$bridge = [Mono.Cecil.AssemblyDefinition]::ReadAssembly($BridgePath)

function Effects($instructions) {
    @($instructions | Where-Object { $_.Operand -is [Mono.Cecil.MethodReference] -and ($_.OpCode.Name -eq 'call' -or $_.OpCode.Name -eq 'callvirt') } |
        ForEach-Object { $_.Operand.DeclaringType.FullName + '::' + $_.Operand.Name } | Where-Object { $_ -notlike '*::get_Item' })
}

try {
    $board = $game.MainModule.Types | Where-Object { $_.FullName -eq 'Hacknet.MissionListingServer' } | Select-Object -First 1
    if (-not $board) { throw 'MissionListingServer type not found.' }
    if ($board.Methods | Where-Object { $_.Name -eq 'acceptMission' }) { throw 'Revisit this regression: game now has acceptMission.' }

    $draw = $board.Methods | Where-Object { $_.Name -eq 'draw' } | Select-Object -First 1
    $native = @($draw.Body.Instructions)
    $start = -1
    for ($i = 0; $i -lt $native.Count; $i++) {
        if ($native[$i].OpCode.Name -eq 'stfld' -and $native[$i].Operand.FullName -eq 'Hacknet.ActiveMission Hacknet.OS::currentMission') {
            $start = $i
            break
        }
    }
    if ($start -lt 0) { throw 'Native Accept branch not found.' }
    $end = $start
    while ($end -lt $native.Count -and -not ($native[$end].OpCode.Name -eq 'stfld' -and $native[$end].Operand.FullName -eq 'System.Int32 Hacknet.MissionListingServer::state')) { $end++ }
    if ($end -ge $native.Count) { throw 'Native Accept branch end not found.' }

    $wanted = @(
        'Hacknet.ComputerLoader::readMission',
        'Hacknet.ActiveMission::sendEmail',
        'Hacknet.ActiveMission::ActivateSuppressedStartFunctionIfPresent',
        'Hacknet.MissionListingServer::removeMission'
    )
    $nativeCalls = Effects $native[$start..$end]
    if (($nativeCalls -join '|') -ne ($wanted -join '|')) {
        throw "Native Accept effects differ from expected sequence. Native=$nativeCalls"
    }

    $adapter = $bridge.MainModule.Types | ForEach-Object { $_.Methods } | Where-Object { $_.Name -eq 'AcceptListing' } | Select-Object -First 1
    if (-not $adapter -or -not $adapter.HasBody) { throw 'HubAdapter.AcceptListing missing from standalone bridge.' }
    $adapterCalls = Effects $adapter.Body.Instructions
    if (($adapterCalls -join '|') -ne ($wanted -join '|')) {
        throw "Adapter AcceptListing effects differ from native Accept. Adapter=$adapterCalls"
    }
    $writes = @($adapter.Body.Instructions | Where-Object { $_.OpCode.Name -eq 'stfld' } | ForEach-Object { $_.Operand.FullName })
    if (($writes -join '|') -ne 'Hacknet.ActiveMission Hacknet.OS::currentMission|System.Int32 Hacknet.MissionListingServer::state') {
        throw "Unexpected adapter state writes: $writes"
    }

    # MissionHubServer (contract:) adapter: login state + postingAcceptFlagRequirements guards
    # must execute BEFORE MissionHubServer.acceptMission.
    $hubAccept = $bridge.MainModule.Types | ForEach-Object { $_.Methods } | Where-Object { $_.Name -eq 'AcceptContract' } | Select-Object -First 1
    if (-not $hubAccept -or -not $hubAccept.HasBody) { throw 'HubAdapter.AcceptContract missing from standalone bridge.' }
    $ins = @($hubAccept.Body.Instructions)
    $acceptCallIdx = -1
    $loginGuardIdx = -1
    $flagGuardIdx = -1
    for ($i = 0; $i -lt $ins.Count; $i++) {
        $opName = $ins[$i].OpCode.Name
        $full = ''
        if ($null -ne $ins[$i].Operand) { $full = $ins[$i].Operand.ToString() }
        if ($opName -eq 'callvirt' -or $opName -eq 'call') {
            if ($full -like '*Hacknet.MissionHubServer::acceptMission*' -and $acceptCallIdx -lt 0) { $acceptCallIdx = $i }
        }
        if ($opName -eq 'ldfld') {
            if ($full -like '*Hacknet.MissionHubServer::activeUserName*' -and $loginGuardIdx -lt 0) { $loginGuardIdx = $i }
            if ($full -like '*Hacknet.MissionHubServer::state*' -and $loginGuardIdx -lt 0) { $loginGuardIdx = $i }
            if ($full -like '*Hacknet.ActiveMission::postingAcceptFlagRequirements*' -and $flagGuardIdx -lt 0) { $flagGuardIdx = $i }
        }
    }
    if ($acceptCallIdx -lt 0) { throw 'AcceptContract does not call MissionHubServer.acceptMission.' }
    if ($loginGuardIdx -lt 0 -or $loginGuardIdx -gt $acceptCallIdx) { throw 'AcceptContract missing login-state guard before acceptMission.' }
    if ($flagGuardIdx -lt 0 -or $flagGuardIdx -gt $acceptCallIdx) { throw 'AcceptContract missing postingAcceptFlagRequirements guard before acceptMission.' }

    'PASS: MissionListingServer has no acceptMission; HubAdapter.AcceptListing mirrors native Accept sequence & writes; HubAdapter.AcceptContract guards login state and postingAcceptFlagRequirements before acceptMission. No game launched.'
} finally { $game.Dispose(); $bridge.Dispose() }
