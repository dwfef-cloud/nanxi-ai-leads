param(
    [Parameter(Mandatory = $true)][ValidateSet('list', 'speak')][string]$Action,
    [string]$TextFile,
    [string]$OutFile,
    [string]$VoiceName = '',
    [int]$Rate = 0,
    [int]$Volume = 100
)

# SAPI 离线配音。用 COM（SpVoice / SpFileStream），不编译任何代码，
# 因此在受限环境里也能跑。输出格式固定为 22kHz/16bit/单声道，
# 调用方（tts.py）随后用 ffmpeg 重采样到 16k——那是 MuseTalk 的要求。
$ErrorActionPreference = 'Stop'

$voice = New-Object -ComObject SAPI.SpVoice
$voices = $voice.GetVoices()

if ($Action -eq 'list') {
    for ($i = 0; $i -lt $voices.Count; $i++) {
        $item = $voices.Item($i)
        $desc = $item.GetDescription()
        $gender = ''
        $lang = ''
        try { $gender = $item.GetAttribute('Gender') } catch { }
        try { $lang = $item.GetAttribute('Language') } catch { }
        $culture = ''
        if ($lang -match '804') { $culture = 'zh-CN' }
        elseif ($lang -match '409') { $culture = 'en-US' }
        Write-Output ("{0}|{1}|{2}" -f $desc, $culture, $gender)
    }
    Write-Output 'OK'
    exit 0
}

if (-not $TextFile -or -not $OutFile) {
    Write-Output 'ERROR 缺少 TextFile 或 OutFile'
    exit 2
}

$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
if ([string]::IsNullOrWhiteSpace($text)) {
    Write-Output 'ERROR 文案为空'
    exit 2
}

$target = -1
for ($i = 0; $i -lt $voices.Count; $i++) {
    if ($voices.Item($i).GetDescription().ToLower().Contains($VoiceName.ToLower())) {
        $target = $i
        break
    }
}
if ($target -ge 0) { $voice.Voice = $voices.Item($target) }

$format = New-Object -ComObject SAPI.SpAudioFormat
$format.Type = 22          # SAFT22kHz16BitMono
$stream = New-Object -ComObject SAPI.SpFileStream
$stream.Format = $format
$stream.Open($OutFile, 3, $false)   # 3 = SSFMCreateForWrite
$voice.AudioOutputStream = $stream
$voice.Rate = $Rate
$voice.Volume = $Volume
$voice.Speak($text)
$stream.Close()

Write-Output 'OK'
