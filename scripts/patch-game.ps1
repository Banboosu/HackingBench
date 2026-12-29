param([Parameter(Mandatory=$true)][string]$GameDirectory)
$ErrorActionPreference = 'Stop'

# Offline patches only, applied to this PROJECT COPY before first launch.
# - SteamAPI.Init() -> ldc.i4.0 (no Steam/cloud connection)
# - LocalDocumentsStorageMethod.get_FullFolderPath -> FolderPath field (real write root)
# - 1-arg Environment.GetFolderPath(SpecialFolder) -> Path.Combine(env("HACKINGBENCH_DOCUMENTS"), specialFolder.ToString())
#   Mutates the original `call` instruction in place (preserving branch targets to it)
#   and uses ONE lazy object local per method for stack ordering.
$game = [IO.Path]::GetFullPath($GameDirectory)
$runtime = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\runtime'))
if (-not $game.StartsWith($runtime + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Refusing to patch a game outside project runtime.'
}

Add-Type -Path (Join-Path $game 'BepInEx\core\Mono.Cecil.dll')
$resolver = New-Object Mono.Cecil.DefaultAssemblyResolver
$resolver.AddSearchDirectory($game)
$resolver.AddSearchDirectory((Join-Path $game 'BepInEx\core'))
$resolver.AddSearchDirectory((Join-Path $game 'BepInEx\plugins'))
$reader = New-Object Mono.Cecil.ReaderParameters
$reader.AssemblyResolver = $resolver
$reader.InMemory = $true

$steamPatches = 0
$documentsPatches = 0
$getterPatches = 0

function Get-AllTypes($types) {
  foreach ($t in $types) {
    $t
    foreach ($nested in (Get-AllTypes $t.NestedTypes)) { $nested }
  }
}

# Short-branch -> long-branch map: Cecil never widens br.s automatically on Write,
# so inserting instructions across an existing br.s silently truncates its sbyte
# displacement (observed on retail Hacknet.exe as `br.s IL_fffffff7`). We widen all
# short branches in modified methods in place (opcode only; Operand reference unchanged).
$shortToLong = @{}
foreach ($pair in @(
  @('Br_S','Br'), @('Brfalse_S','Brfalse'), @('Brtrue_S','Brtrue'),
  @('Beq_S','Beq'), @('Bge_S','Bge'), @('Bgt_S','Bgt'), @('Ble_S','Ble'), @('Blt_S','Blt'),
  @('Bne_Un_S','Bne_Un'), @('Bge_Un_S','Bge_Un'), @('Bgt_Un_S','Bgt_Un'),
  @('Ble_Un_S','Ble_Un'), @('Blt_Un_S','Blt_Un'), @('Leave_S','Leave')
)) {
  $shortToLong[[Mono.Cecil.Cil.OpCodes]::$($pair[0])] = [Mono.Cecil.Cil.OpCodes]::$($pair[1])
}
$shortNames = @{}
foreach ($k in @($shortToLong.Keys)) { $shortNames[$k.Name] = $shortToLong[$k] }
$brInline = [Mono.Cecil.Cil.OperandType]::InlineBrTarget
$brShort = [Mono.Cecil.Cil.OperandType]::ShortInlineBrTarget
$swInline = [Mono.Cecil.Cil.OperandType]::InlineSwitch

try {
  foreach ($relative in @('Hacknet.exe','BepInEx\plugins\PathfinderAPI.dll','BepInEx\core\BepInEx.Hacknet.dll')) {
    $file = Join-Path $game $relative
    $tmpFile = $file + '.bench-patched'
    $a = [Mono.Cecil.AssemblyDefinition]::ReadAssembly($file, $reader)
    try {
      $module = $a.MainModule
      $getEnv = $module.ImportReference([Environment].GetMethod('GetEnvironmentVariable', [type[]]@([string])))
      $toStringMethod = $module.ImportReference([object].GetMethod('ToString', [type[]]@()))
      $pathCombine = $module.ImportReference([System.IO.Path].GetMethod('Combine', [type[]]@([string], [string])))

      if ($relative -eq 'Hacknet.exe') {
        $type = $module.Types | Where-Object { $_.FullName -eq 'Hacknet.PlatformAPI.Storage.LocalDocumentsStorageMethod' } | Select-Object -First 1
        if (-not $type) { throw 'Unsupported game: LocalDocumentsStorageMethod type not found.' }
        $folderField = $type.Fields | Where-Object { $_.Name -eq 'FolderPath' } | Select-Object -First 1
        $getter = $type.Methods | Where-Object { $_.Name -eq 'get_FullFolderPath' } | Select-Object -First 1
        if (-not $getter -or -not $getter.HasBody -or -not $folderField) { throw 'Unsupported game: save-root getter or FolderPath field not found.' }
        $body = $getter.Body
        $body.Instructions.Clear()
        $body.ExceptionHandlers.Clear()
        $body.Variables.Clear()
        $body.InitLocals = $false
        $il = $body.GetILProcessor()
        $il.Append($il.Create([Mono.Cecil.Cil.OpCodes]::Ldarg_0))
        $il.Append($il.Create([Mono.Cecil.Cil.OpCodes]::Ldfld, $folderField))
        $il.Append($il.Create([Mono.Cecil.Cil.OpCodes]::Ret))
        $body.MaxStackSize = 2
        $getterPatches++
      }

      foreach ($t in (Get-AllTypes $module.Types)) {
        foreach ($m in $t.Methods) {
          if (-not $m.HasBody) { continue }
          $body = $m.Body
          $il = $body.GetILProcessor()
          # Snapshot before inserting so our new instructions are never re-visited.
          $snapshot = @($body.Instructions)
          $tmpLocal = $null
          $bodyExpanded = $false
          foreach ($i in $snapshot) {
            if ($i.OpCode -ne [Mono.Cecil.Cil.OpCodes]::Call -or $i.Operand -isnot [Mono.Cecil.MethodReference]) { continue }
            $called = $i.Operand
            if ($called.DeclaringType.FullName -eq 'Steamworks.SteamAPI' -and $called.Name -eq 'Init' -and
                $called.Parameters.Count -eq 0 -and $called.ReturnType.FullName -eq 'System.Boolean') {
              $i.OpCode = [Mono.Cecil.Cil.OpCodes]::Ldc_I4_0
              $i.Operand = $null
              $steamPatches++
            }
            elseif ($called.DeclaringType.FullName -eq 'System.Environment' -and $called.Name -eq 'GetFolderPath' -and $called.Parameters.Count -eq 1) {
              # Original stack has [specialFolder:int32] on top. Mutate $i in place so
              # every branch targeting $i still targets the first instruction of our chain.
              $specialFolderRef = $module.ImportReference($called.Parameters[0].ParameterType)
              if ($null -eq $tmpLocal) {
                $tmpLocal = New-Object Mono.Cecil.Cil.VariableDefinition($module.TypeSystem.Object)
                $body.Variables.Add($tmpLocal)
                $body.InitLocals = $true
              }

              $i.OpCode = [Mono.Cecil.Cil.OpCodes]::Box
              $i.Operand = $specialFolderRef

              $n1 = $il.Create([Mono.Cecil.Cil.OpCodes]::Stloc, $tmpLocal)
              $n2 = $il.Create([Mono.Cecil.Cil.OpCodes]::Ldstr, 'HACKINGBENCH_DOCUMENTS')
              $n3 = $il.Create([Mono.Cecil.Cil.OpCodes]::Call, $getEnv)
              $n4 = $il.Create([Mono.Cecil.Cil.OpCodes]::Ldloc, $tmpLocal)
              $n5 = $il.Create([Mono.Cecil.Cil.OpCodes]::Callvirt, $toStringMethod)
              $n6 = $il.Create([Mono.Cecil.Cil.OpCodes]::Call, $pathCombine)

              # Redirect branches that targeted the instruction AFTER `call GetFolderPath`
              # (e.g. ternary merge points) to $n6, the LAST instruction of our replacement
              # sequence. Otherwise they would jump over n1..n6 and leave an unboxed/boxed
              # stack value mismatch. Branches to $i itself keep targeting $i (first step).
              $oldNext = $i.Next
              if ($null -ne $oldNext) {
                foreach ($ins in $snapshot) {
                  $ot = $ins.OpCode.OperandType
                  if ((($ot -eq $brInline) -or ($ot -eq $brShort)) -and ($ins.Operand -eq $oldNext)) {
                    $ins.Operand = $n6
                  } elseif ($ot -eq $swInline) {
                    $targets = $ins.Operand
                    for ($k = 0; $k -lt $targets.Count; $k++) {
                      if ($targets[$k] -eq $oldNext) { $targets[$k] = $n6 }
                    }
                  }
                }
              }

              $prev = $i
              foreach ($nextIns in @($n1, $n2, $n3, $n4, $n5, $n6)) {
                $il.InsertAfter($prev, $nextIns)
                $prev = $nextIns
              }
              if ($body.MaxStackSize -lt 16) { $body.MaxStackSize = 16 }
              $bodyExpanded = $true
              $documentsPatches++
            }
          }
          if ($bodyExpanded) {
            foreach ($ins in $body.Instructions) {
              $longOp = $shortNames[$ins.OpCode.Name]
              if ($null -ne $longOp) { $ins.OpCode = $longOp }
            }
          }
        }
      }
      $a.Write($tmpFile)
    } finally { $a.Dispose() }
    Move-Item -LiteralPath $tmpFile -Destination $file -Force
  }
  if ($getterPatches -lt 1 -or $steamPatches -lt 1 -or $documentsPatches -lt 1) {
    throw "Unsupported game: expected patch counts missing (getter=$getterPatches, steam=$steamPatches, documents=$documentsPatches)."
  }
} finally { $resolver.Dispose() }

# Do NOT remove RemoteStorageRunning reads: Pathfinder's verified IL patch relies on those instructions.
# C# bridge startup + menu.status enforce HACKINGBENCH_DOCUMENTS presence and real FolderPath write isolation.
Write-Output "Offline patch v3 OK: FolderPath getter patched ($getterPatches); Steam Init disabled ($steamPatches); GetFolderPath redirected to HACKINGBENCH_DOCUMENTS ($documentsPatches)."
