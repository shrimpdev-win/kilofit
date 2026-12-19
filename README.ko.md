<p align="center"><img src="src-tauri/icons/app-icon.svg" width="88" alt="KiloFit"></p>
<h1 align="center">KiloFit · 딱맞춤</h1>
<p align="center">사진 여러 장의 해상도와 용량(목표 KB)을 내 PC 안에서 한 번에 맞추는 Windows 앱입니다.</p>

<p align="center">
  <a href="https://shrimpdev.win/ko/programs/kilofit/"><img alt="shrimpdev.win에서 다운로드" src="https://img.shields.io/badge/Download-shrimpdev.win-e5484d?style=flat"></a>
  <a href="https://github.com/shrimpdev-win/kilofit/actions/workflows/check.yml"><img alt="Checks" src="https://github.com/shrimpdev-win/kilofit/actions/workflows/check.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/License-GPL--3.0--only-1f6feb"></a>
  <a href="https://shrimpdev.win/ko/programs/kilofit/"><img alt="버전 v0.2.0" src="https://img.shields.io/badge/Version-v0.2.0-15803d"></a>
  <img alt="Rust · Tauri 2 · React 19" src="https://img.shields.io/badge/Stack-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20React%2019-43556c">
  <img alt="Windows 10 / 11 x64" src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078d4">
  <img alt="EN · KO · JA · ZH" src="https://img.shields.io/badge/Languages-EN%20%C2%B7%20KO%20%C2%B7%20JA%20%C2%B7%20ZH-654e88">
</p>

<p align="center">
  <strong><a href="https://shrimpdev.win/ko/programs/kilofit/">공식 사이트 및 Windows 다운로드 (shrimpdev.win)</a></strong>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>한국어</strong>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hero-light.png">
  <img src="docs/screenshots/hero-light.png" alt="KiloFit 기본 화면: 예시 사진의 해상도·예상 용량·절감률 목록과 변환 설정" width="100%">
</picture>

*화면의 사진과 파일 이름은 설명용으로 만든 예시입니다.*

---

## 왜 KiloFit인가요?

쇼핑몰, 블로그, 제출 서류는 정해진 크기에 "500KB 이하" 같은 조건을 함께 요구할 때가 많습니다. KiloFit은 폴더 전체에 두 조건을 한 번에 적용하고, 시작하기 전에 예상 결과를 보여 줍니다.

- **내 PC에서만 처리합니다.** 사진을 업로드하지 않고 회원 가입도 없습니다.
- **목표 용량을 지킵니다.** KB 상한을 정하면 그 안에 들어가는 가장 높은 품질을 찾습니다. 맞출 수 없는 사진은 상한을 넘겨 저장하지 않고 따로 알려 줍니다.
- **원본을 보호합니다.** 결과는 기본으로 `output` 폴더에 저장하고, 이름이 겹치면 번호를 붙입니다. 원본 교체는 별도 옵션이며 실행 전에 다시 확인합니다.

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| **크기 조절** | 긴 변, 가로, 세로, 맞춤, 비율(%), 중앙 크롭, 여백 채우기. 원본보다 커지지 않게 막을 수 있습니다 |
| **형식** | JPEG, PNG, WebP를 읽고 저장합니다. 움직이는 이미지는 제외합니다 |
| **압축** | 형식에 따라 품질, 목표 용량(KB), 무손실 중에서 고릅니다 |
| **예상 결과** | 변환 전에 체크한 사진마다 예상 크기, 용량, 절감률을 표시합니다 |
| **크게 비교** | 원본과 결과를 맞춤, 100%, 200%로 나란히 보며 형식과 품질을 조절합니다 |
| **용량 증가 가드** | 결과가 더 작아지지 않으면 건너뛰고, 원본이 이미 모든 조건을 만족하면 그대로 복사합니다 |
| **메타데이터** | 기본으로 GPS와 EXIF 등을 모두 지웁니다. 저작권만 남기거나 모두 유지할 수도 있습니다 |
| **프리셋** | 고칠 수 있는 기본 프리셋 6종과 직접 만든 프리셋. `Alt+1`~`Alt+9` 단축키를 지정합니다 |
| **일괄 작업** | 일시정지, 재개, 취소, 실패한 사진만 다시 시도 |
| **출력 규칙** | `{name}`, `{width}`, `{height}`, `{index}` 파일명 패턴과 하위 폴더 구조 유지 |
| **화면** | 색상 팔레트 5종, 라이트·다크·시스템 테마, 4개 언어 |

<p align="center">
  <img src="docs/screenshots/compare-light.png" alt="원본과 예상 결과를 분할선으로 나눠 보는 크게 비교 화면" width="100%">
</p>

## 단축키

| 단축키 | 동작 |
| --- | --- |
| `Ctrl+O` / `Ctrl+Shift+O` | 파일 추가 / 폴더 추가 |
| `Ctrl+F` | 목록 검색 |
| `Ctrl+Enter` | 일괄 변환 시작 |
| `Alt+1` ~ `Alt+9` | 프리셋 적용 |
| `Space` / `Delete` | 선택한 사진 체크 전환 / 체크한 사진을 목록에서 제거 |
| `Enter` | 크게 비교 열기 |
| `←` / `→`, `0` / `1` / `2` | 비교 화면에서 이전 / 다음 사진, 맞춤 / 100% / 200% |
| `Esc` | 열린 창 닫기, 변환 중이면 취소 확인 |

## 다운로드 및 설치

Windows x64 설치 파일은 공식 **shrimpdev.win** 페이지에서 받으세요. 현재 사용자에게만 설치하므로 관리자 권한이 필요 없습니다.

- **English**: [**Download KiloFit on shrimpdev.win**](https://shrimpdev.win/en/programs/kilofit/)
- **한국어**: [**shrimpdev.win에서 KiloFit 내려받기**](https://shrimpdev.win/ko/programs/kilofit/)
- **日本語**: [**shrimpdev.win で KiloFit をダウンロード**](https://shrimpdev.win/ja/programs/kilofit/)
- **简体中文**: [**在 shrimpdev.win 下载 KiloFit**](https://shrimpdev.win/zh/programs/kilofit/)

공식 설치 파일은 shrimpdev.win에서만 배포합니다. 아직 코드 서명이 없어 Windows SmartScreen 경고가 나올 수 있습니다.

## 소스에서 빌드하기

### 준비물 (Windows 10/11 x64)

- [Rust](https://www.rust-lang.org/) stable MSVC 툴체인과 Visual Studio Build Tools의 **C++를 사용한 데스크톱 개발**
- [Node.js](https://nodejs.org/) 24 LTS (24.15 이상)
- Microsoft Edge WebView2 런타임 (Windows 11과 최신 Windows 10에 포함)

### 개발과 검사

```powershell
npm ci
npm run tauri dev          # 앱 실행
npm run typecheck
npm test                   # 화면 단위 테스트
npm run test:rust          # 백엔드 테스트
npm run test:installer     # 설치 프로그램 테스트
```

브라우저 테스트는 처음 한 번 `npx playwright install chromium`을 실행한 뒤 `npm run test:e2e`로 돌립니다.

### 설치 파일 만들기

```powershell
npx tauri build            # NSIS와 MSI 패키지
npm run build:setup        # NSIS 패키지를 KiloFit 설치 프로그램으로 감싸기
```

결과는 `src-tauri/target/release/bundle/`에 만들어집니다.

## 프로젝트 구조

| 경로 | 내용 |
| --- | --- |
| `src/` | React·TypeScript 화면, 번역, 브라우저 테스트용 모의 백엔드 |
| `src-tauri/` | Rust 백엔드: 이미지 처리, 일괄 작업, 안전한 저장, 설정 |
| `installer/` | 내장한 NSIS 패키지를 검증하고 실행하는 설치 프로그램 (Rust, `tao`, `wry`) |
| `e2e/` | Playwright 브라우저·접근성 테스트 |
| `scripts/` | 아이콘 생성과 설치 파일 패키징 |
| `docs/` | [구조 설명](docs/ARCHITECTURE.md)과 스크린샷 |

[CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md)도 참고하세요.

## 라이선스

Copyright © 2026 shrimpdev. KiloFit은 **GNU General Public License v3.0 only**(`GPL-3.0-only`)로 배포하는 자유 소프트웨어입니다. 전문은 [LICENSE](LICENSE), 포함된 오픈소스 고지는 [installer/src/notices.txt](installer/src/notices.txt)에 있습니다.
