# 글마다 카드뉴스 썸네일을 만든다.
#
# 2026-12-01 칼럼 229편에 이미지가 한 장도 없었다. og:image 도 전부 같은 사진이라
# 공유하거나 검색결과에 뜰 때 글이 다 똑같아 보인다.
#
# 바탕은 og-image.jpg (글자 없는 2인 사진) 를 쓴다.
# carousel-yoon-seongho.jpg 는 "윤성호 변호사" 글자가 박혀 있어 제목을 덧씌우면 겹친다.
#
# 왼쪽에 어두운 판을 깔고 제목을 얹는다. 사람 얼굴은 오른쪽에 그대로 남긴다.
# 자격 표기(전문·출신)는 넣지 않는다 — 광고규정에 걸리는 자리라 사람이 정할 일이다.
#
# 반드시 pwsh 로 돌린다. 구버전 powershell(5.1) 은 이 파일을 CP949 로 읽어
# 한글이 깨지고 파싱부터 실패한다.
#   pwsh -NoProfile -File scripts/author/make-cards.ps1 -Slug 슬러그 -Title "제목"
#   pwsh -NoProfile -File scripts/author/make-cards.ps1 -All

param(
  [string]$Slug = "",
  [string]$Title = "",
  [switch]$All
)

Add-Type -AssemblyName System.Drawing

$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$root = Join-Path $root "with-yoon-law"
if (-not (Test-Path $root)) { $root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path }

$basePath = Join-Path $root "og-image.jpg"
$outDir   = Join-Path $root "images\cards"
New-Item -ItemType Directory -Force $outDir | Out-Null

# 제목을 폭에 맞춰 줄로 나눈다. 한글은 공백이 적어 글자 단위로도 끊는다.
function Split-Lines([string]$text, [System.Drawing.Graphics]$g, [System.Drawing.Font]$font, [int]$maxWidth) {
  $lines = @()
  $cur = ""
  foreach ($word in ($text -split '\s+')) {
    $try = if ($cur) { "$cur $word" } else { $word }
    if ($g.MeasureString($try, $font).Width -le $maxWidth) { $cur = $try; continue }
    if ($cur) { $lines += $cur; $cur = "" }
    # 한 낱말이 통째로 넘치면 글자 단위로 자른다
    $piece = ""
    foreach ($ch in $word.ToCharArray()) {
      $t2 = $piece + $ch
      if ($g.MeasureString($t2, $font).Width -le $maxWidth) { $piece = $t2 }
      else { $lines += $piece; $piece = [string]$ch }
    }
    $cur = $piece
  }
  if ($cur) { $lines += $cur }
  return $lines
}

function New-Card([string]$slug, [string]$title) {
  $base = [System.Drawing.Image]::FromFile($basePath)
  $W = 1200; $H = 630
  $bmp = New-Object System.Drawing.Bitmap($W, $H)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'ClearTypeGridFit'
  $g.InterpolationMode = 'HighQualityBicubic'
  # 사진을 오른쪽으로 민다. 그대로 두면 제목이 나이 드신 변호사 얼굴 위에 얹힌다.
  $g.DrawImage($base, 250, 0, $W, $H)

  # 사진 전체를 한 겹 눌러 둔다. 이게 없으면 판이 끝나는 자리에 세로 선이 보인다.
  $veil = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(70, 14, 18, 28))
  $g.FillRectangle($veil, 0, 0, $W, $H)

  # 왼쪽 어두운 판. 오른쪽으로 갈수록 투명해져 사진과 자연스럽게 섞인다.
  $rect = New-Object System.Drawing.Rectangle(0, 0, 860, $H)
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(252, 12, 16, 26),
    [System.Drawing.Color]::FromArgb(0, 12, 16, 26),
    [System.Drawing.Drawing2D.LinearGradientMode]::Horizontal)
  $g.FillRectangle($brush, $rect)

  # 노란 포인트 바 — 사이트 색을 따른다
  $yellow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 245, 197, 24))
  $g.FillRectangle($yellow, 72, 96, 92, 7)

  $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $grey  = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(205, 228, 232, 240))

  # 제목이 길면 글씨를 줄여 네 줄 안에 담는다
  $size = 52
  do {
    $font = New-Object System.Drawing.Font("Malgun Gothic", $size, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $lines = Split-Lines $title $g $font 620
    if ($lines.Count -le 4) { break }
    $font.Dispose(); $size -= 4
  } while ($size -ge 32)

  $y = 150
  foreach ($line in $lines) {
    $g.DrawString($line, $font, $white, 72, $y)
    $y += [int]($size * 1.38)
  }

  $small = New-Object System.Drawing.Font("Malgun Gothic", 23, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $g.DrawString("법률사무소 위드윤 · 윤성호 변호사", $small, $grey, 72, 520)

  $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $p = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, 82)
  $out = Join-Path $outDir "$slug.jpg"
  $bmp.Save($out, $enc, $p)

  $font.Dispose(); $small.Dispose(); $g.Dispose(); $bmp.Dispose(); $base.Dispose()
  return $out
}

if ($All) {
  $posts = Get-Content (Join-Path $root "blog\posts.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  $queue = @()
  $qPath = Join-Path $root "blog\scheduled.json"
  if (Test-Path $qPath) { $queue = Get-Content $qPath -Raw -Encoding UTF8 | ConvertFrom-Json }
  # 변수 이름을 $all 로 두면 -All 스위치와 같은 이름이라 덮어써진다. PowerShell 은 대소문자를 안 가린다.
  $items = @($posts) + @($queue)
  $n = 0
  foreach ($p in $items) {
    if (-not $p.slug -or -not $p.title) { continue }
    $target = Join-Path $outDir "$($p.slug).jpg"
    if (Test-Path $target) { continue }
    New-Card $p.slug $p.title | Out-Null
    $n++
  }
  # 요약은 영문으로 낸다. node 가 pwsh 출력을 CP949 로 읽어 한글이 깨져 로그에 남는다.
  Write-Output "$n new / $($items.Count) total"
} elseif ($Slug -and $Title) {
  $out = New-Card $Slug $Title
  Write-Output "생성: $out"
} else {
  Write-Output "사용법: -Slug 슬러그 -Title 제목   또는   -All"
}
