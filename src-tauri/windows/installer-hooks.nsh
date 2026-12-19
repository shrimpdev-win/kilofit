; 딱맞춤 · KiloFit Windows 설치 마법사 브랜딩·설명 훅 (한국어 / English / 日本語 / 简体中文)
; 언어 ID: 1042 Korean, 1033 English, 1041 Japanese, 2052 SimpChinese

!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_HEADERIMAGE_UNBITMAP_STRETCH AspectFitHeight
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_TEXTCOLOR "0F172A"

SetFont /LANG=1042 "맑은 고딕" 9
SetFont /LANG=1033 "Segoe UI" 9
SetFont /LANG=1041 "Meiryo UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9

LangString KiloFitDescription 1042 "외부 서버 업로드 없이 로컬에서 이미지 해상도와 용량(목표 KB)을 초고속 일괄 최적화하는 데스크톱 앱입니다."
LangString KiloFitDescription 1033 "Local high-speed batch image resizer and KB target compressor with zero cloud upload."
LangString KiloFitDescription 1041 "クラウド送信なしでローカル高速一括リサイズ・目標KB圧縮を行うデスクトップアプリです。"
LangString KiloFitDescription 2052 "无需上传云端，在本地高速批量调整图片分辨率并压缩至目标 KB 大小的桌面工具。"

LangString KiloFitWelcomeTitle 1042 "이미지 용량·해상도를 한 번에,$\r$\n딱맞춤 · KiloFit"
LangString KiloFitWelcomeText 1042 "스마트스토어 상품 사진, 블로그·보고서 이미지를$\r$\n원하는 해상도와 목표 용량(예: 500KB 이하)으로$\r$\n한 번에 깔끔하게 변환합니다.$\r$\n$\r$\n• 100% 로컬 처리 (외부 서버 전송 없음)$\r$\n• JPEG · PNG · WebP 일괄 변환 및 대형 화질 비교$\r$\n• GPS/촬영 정보 자동 제거 및 원본 안전 보호$\r$\n$\r$\n[다음]을 눌러 설치를 시작하세요."
LangString KiloFitFinishTitle 1042 "딱맞춤 · KiloFit 설치가$\r$\n완료되었습니다"
LangString KiloFitFinishText 1042 "이제 사진 폴더를 끌어다 놓고 원하는 프리셋으로$\r$\n바로 용량과 해상도를 일괄 변경할 수 있습니다.$\r$\n$\r$\n[마침]을 누르면 설치 마법사가 닫힙니다."

LangString KiloFitWelcomeTitle 1033 "Exact size & KB in one click,$\r$\nKiloFit"
LangString KiloFitWelcomeText 1033 "Batch resize and compress photos to exact pixel dimensions and target file sizes (e.g. under 500 KB) right on your PC.$\r$\n$\r$\n• 100% offline local processing — zero uploads$\r$\n• JPEG, PNG, and WebP conversion with full-screen zoom compare$\r$\n• Automatic GPS/EXIF privacy stripping and safe non-destructive output$\r$\n$\r$\nClick Next to begin installation."
LangString KiloFitFinishTitle 1033 "KiloFit is ready"
LangString KiloFitFinishText 1033 "Drop your photos or folders into KiloFit and optimize them in seconds.$\r$\n$\r$\nClick Finish to close setup."

LangString KiloFitWelcomeTitle 1041 "解像度も容量(KB)も一括でぴったり、$\r$\nKiloFit"
LangString KiloFitWelcomeText 1041 "EC商品写真やブログ・資料用の画像を、$\r$\n指定した解像度と目標容量(例: 500KB以下)へ$\r$\nローカルで高速に一括変換します。$\r$\n$\r$\n• 100% オフライン処理（外部送信なし）$\r$\n• JPEG / PNG / WebP 変換と拡大ビフォー・アフター比較$\r$\n• GPS/EXIF自動削除と原本保護$\r$\n$\r$\n「次へ」をクリックしてインストールを開始してください。"
LangString KiloFitFinishTitle 1041 "KiloFit のインストールが$\r$\n完了しました"
LangString KiloFitFinishText 1041 "写真フォルダをドラッグ＆ドロップするだけで、$\r$\nすぐに一括最適化を始められます。$\r$\n$\r$\n「完了」をクリックしてセットアップを閉じます。"

LangString KiloFitWelcomeTitle 2052 "分辨率与目标容量(KB)一键搞定，$\r$\nKiloFit"
LangString KiloFitWelcomeText 2052 "将商品照片、博客配图与文档图片在本地高速批量调整为$\r$\n指定分辨率和目标体积（如 500KB 以下）。$\r$\n$\r$\n• 100% 本地离线处理（绝不上传服务器）$\r$\n• 支持 JPEG / PNG / WebP 转换与大图缩放对比$\r$\n• 自动清除 GPS/EXIF 隐私信息并保护原图$\r$\n$\r$\n点击“下一步”开始安装。"
LangString KiloFitFinishTitle 2052 "KiloFit 安装完成"
LangString KiloFitFinishText 2052 "现在即可拖入图片或文件夹，使用预设快速批量压缩优化。$\r$\n$\r$\n点击“完成”关闭安装向导。"

!define MUI_WELCOMEPAGE_TITLE "$(KiloFitWelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(KiloFitWelcomeText)"
!define MUI_FINISHPAGE_TITLE "$(KiloFitFinishTitle)"
!define MUI_FINISHPAGE_TEXT "$(KiloFitFinishText)"

VIAddVersionKey "CompanyName" "shrimpdev"
VIAddVersionKey "Comments" "KiloFit (딱맞춤) - Local high-speed batch image resizer and KB target compressor"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "${UNINSTKEY}" "Comments" "$(KiloFitDescription)"
!macroend
