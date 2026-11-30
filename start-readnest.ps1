<#
.SYNOPSIS
    以固定 origin 启动 ReadNest 本地静态服务。

.DESCRIPTION
    浏览器 IndexedDB 按协议、主机和端口隔离。本脚本始终使用
    http://127.0.0.1:5577/index.html，不切换到 5500 或随机端口。

    启动顺序：
    1. 为当前进程写入 NO_PROXY / no_proxy；
    2. 探测 5577 是否已有 ReadNest 页面，有则直接复用并打开浏览器；
    3. 端口被其他应用占用时明确失败，不启动任何替代服务；
    4. 端口空闲时用 python -m http.server 绑定 127.0.0.1:5577；
    5. 等待页面可读后打开默认浏览器，并保持服务前台运行。

.PARAMETER NoBrowser
    只启动或复用服务，不打开浏览器；供自动化验证使用，不改变固定端口。

.PARAMETER ReadyTimeoutSeconds
    等待 Python 静态服务就绪的最长秒数，默认 20 秒。

.NOTES
    纯 PowerShell 脚本，不依赖 npm 或构建工具；不会修改业务数据。
#>
[CmdletBinding()]
param(
    [switch] $NoBrowser,
    [int] $ReadyTimeoutSeconds = 20
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Net.Http

$ReadNestAddress = '127.0.0.1'
$ReadNestPort = 5577
$ReadNestPageUrl = 'http://127.0.0.1:5577/index.html'
$ReadNestTitleMarker = '<title>\s*ReadNest\s*</title>'
$ReadNestRepoRoot = $PSScriptRoot

<#
.SYNOPSIS
    把回环地址追加到指定代理环境变量。
.DESCRIPTION
    保留用户已有条目，只补充 127.0.0.1 与 localhost，避免系统代理劫持本机请求。
#>
function Add-ProcessNoProxy {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Name,
        [string[]] $Entries = @('127.0.0.1', 'localhost')
    )

    $current = [Environment]::GetEnvironmentVariable($Name, 'Process')
    $values = @()
    if ($current) {
        $values = @($current -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }

    foreach ($entry in $Entries) {
        if ($entry -and $values -notcontains $entry) {
            $values += $entry
        }
    }

    [Environment]::SetEnvironmentVariable($Name, ($values -join ','), 'Process')
}

<#
.SYNOPSIS
    检测 TCP 端口是否已有进程监听。
.DESCRIPTION
    用于区分“端口空闲”和“端口被非 HTTP 应用占用”。超时或连接异常都按未监听处理。
#>
function Test-TcpPortListening {
    param(
        [Parameter(Mandatory = $true)]
        [string] $HostName,
        [Parameter(Mandatory = $true)]
        [int] $Port,
        [int] $TimeoutMilliseconds = 800
    )

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($HostName, $Port)
        if (-not $task.Wait($TimeoutMilliseconds)) {
            return $false
        }
        return $client.Connected
    }
    catch {
        return $false
    }
    finally {
        $client.Dispose()
    }
}

<#
.SYNOPSIS
    探测目标地址并归类为 readnest / other / closed。
.DESCRIPTION
    - readnest：HTTP 2xx 且页面标题为 ReadNest；
    - other：端口有 HTTP 响应但不是 ReadNest，或 TCP 已监听但未返回可识别页面；
    - closed：连接被拒绝且没有监听者。
    探测显式绕过系统代理，避免 127.0.0.1 被代理转发。
#>
function Get-ReadNestEndpointState {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Url,
        [int] $TimeoutSeconds = 2
    )

    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds([Math]::Max(1, $TimeoutSeconds))

    try {
        $response = $client.GetAsync($Url).GetAwaiter().GetResult()
        $statusCode = [int]$response.StatusCode
        $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if ($statusCode -ge 200 -and $statusCode -lt 300 -and $body -match $ReadNestTitleMarker) {
            return 'readnest'
        }
        return 'other'
    }
    catch [System.Threading.Tasks.TaskCanceledException] {
        Write-Verbose "探测超时：$Url"
    }
    catch [System.Net.Http.HttpRequestException] {
        Write-Verbose "探测失败：$Url（$($_.Exception.Message)）"
    }
    finally {
        $client.Dispose()
    }

    $uri = [Uri]$Url
    if (Test-TcpPortListening -HostName $uri.Host -Port $uri.Port) {
        return 'other'
    }
    return 'closed'
}

<#
.SYNOPSIS
    解析可用的 python 命令。
.DESCRIPTION
    未安装或命令不可执行时抛出明确错误，不尝试其它端口或替代服务。
#>
function Resolve-PythonExecutable {
    $command = Get-Command python -ErrorAction SilentlyContinue
    if (-not $command) {
        throw '未找到 python 命令。请安装 Python 3 并确保 python 在 PATH 中。'
    }

    $versionOutput = & $command.Source --version 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "python 命令不可执行：$($command.Source)"
    }
    Write-Verbose "使用 Python：$($versionOutput -join ' ')"
    return $command.Source
}

<#
.SYNOPSIS
    以固定地址和端口启动 Python 静态服务，等待就绪后打开浏览器。
.DESCRIPTION
    成功时保持前台等待；退出或 Ctrl+C 时停止由本脚本拉起的 Python 子进程。
    端口占用、Python 提前退出和就绪超时都返回非零。
#>
function Start-ReadNestServer {
    $pythonPath = Resolve-PythonExecutable
    $arguments = @('-m', 'http.server', [string]$ReadNestPort, '--bind', $ReadNestAddress)

    Write-Host "启动 ReadNest 静态服务：python $($arguments -join ' ')"
    $server = Start-Process -FilePath $pythonPath `
        -ArgumentList $arguments `
        -WorkingDirectory $ReadNestRepoRoot `
        -WindowStyle Hidden `
        -PassThru

    try {
        $deadline = (Get-Date).AddSeconds([Math]::Max(1, $ReadyTimeoutSeconds))
        $state = 'closed'
        while ((Get-Date) -lt $deadline) {
            if ($server.HasExited) {
                throw "Python 静态服务提前退出（退出码 $($server.ExitCode)）。端口 $ReadNestPort 可能已被占用。"
            }

            $state = Get-ReadNestEndpointState -Url $ReadNestPageUrl
            if ($state -eq 'readnest') {
                break
            }
            Start-Sleep -Milliseconds 250
        }

        if ($state -ne 'readnest') {
            throw "等待 $ReadNestPageUrl 就绪超时（$ReadyTimeoutSeconds 秒）。"
        }

        Write-Host "ReadNest 已启动：$ReadNestPageUrl"
        Write-Host "IndexedDB origin 固定为 http://127.0.0.1:5577；按 Ctrl+C 停止本地服务。"
        if (-not $NoBrowser) {
            Start-Process $ReadNestPageUrl
        }

        Wait-Process -Id $server.Id
        $server.Refresh()
        if ($server.HasExited -and $server.ExitCode -ne 0) {
            [Console]::Error.WriteLine("Python 静态服务异常退出（退出码 $($server.ExitCode)）。")
            return 1
        }
        return 0
    }
    finally {
        if (-not $server.HasExited) {
            Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
        }
    }
}

<#
.SYNOPSIS
    主流程：固定端口探测、复用或启动。
.OUTPUTS
    0 表示服务已复用或正常启动；1 表示端口占用、Python 缺失或启动失败。
#>
function Invoke-ReadNestMain {
    Add-ProcessNoProxy -Name 'NO_PROXY'
    Add-ProcessNoProxy -Name 'no_proxy'

    $state = Get-ReadNestEndpointState -Url $ReadNestPageUrl
    if ($state -eq 'readnest') {
        Write-Host "检测到 ReadNest 已在 $ReadNestPageUrl 运行，复用现有服务。"
        if (-not $NoBrowser) {
            Start-Process $ReadNestPageUrl
        }
        return 0
    }

    if ($state -eq 'other') {
        [Console]::Error.WriteLine("错误：端口 $ReadNestPort 已被其他应用占用，未启动 ReadNest。")
        [Console]::Error.WriteLine('请释放该端口后重试；本脚本不会改用 5500 或随机端口，以免产生新的 IndexedDB origin。')
        return 1
    }

    try {
        return Start-ReadNestServer
    }
    catch {
        [Console]::Error.WriteLine("错误：$($_.Exception.Message)")
        return 1
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-ReadNestMain)
}
