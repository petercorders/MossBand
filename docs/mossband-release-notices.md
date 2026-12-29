# 출시용 오픈소스 고지 검토

Mossband와 [새 앱 아이콘 원본](../src-tauri/icons/mossband.svg)은 [MIT](../LICENSE)로 배포한다. PNG는 Tauri의 시작 이미지와 한영 README에 쓰이고, ICNS는 macOS 번들의 Finder와 Dock 아이콘에 쓰인다. 두 파일은 새 원본을 래스터로 변환해 만든 것이다.

기준 잠금 파일의 고지에서 전문이 부족하다고 표시된 Cargo 패키지는 19개였다. 아래 라이선스를 적용한 뒤 현재 macOS 런타임 의존성이 적용하는 라이선스 중 미확인 전문은 0개다. `OR`는 전문이 있는 선택지 하나를, `AND`는 각 조건을 모두 적용한다. Cargo 패키지의 VCS 커밋과 원문의 주소·SHA-256은 [출처 목록](../scripts/notice-sources/index.json)에 고정했다. 앱의 **정보 → 오픈소스 고지** 및 [고지 인덱스](../scripts/notices-index.json)에서 원래 표기와 선택 결과를 확인할 수 있다.

| Cargo 패키지 | 적용 라이선스와 근거 |
|---|---|
| block2 0.6.2, objc2 0.6.5, objc2-encode 4.1.0, objc2-foundation 0.3.2 | MIT. 해당 버전의 원저장소가 MIT를 지정한다. 표준 SPDX 전문과 원저장소 고지를 함께 표시하고, 표준 문구의 저작권자 자리표시는 그대로 둔다. |
| brotli-decompressor 6.4.2 | BSD-3-Clause. 공식 저장소 `LICENSE`의 전문을 적용한다. |
| dispatch2 0.3.1, objc2-app-kit 0.3.2, objc2-core-foundation 0.3.2, objc2-core-graphics 0.3.2, objc2-exception-helper 0.1.1, objc2-io-surface 0.3.2, objc2-quartz-core 0.3.2, objc2-uniform-type-identifiers 0.3.2, objc2-user-notifications 0.3.2, objc2-web-kit 0.3.2 | Apache-2.0. 해당 저장소가 가리키는 전문을 적용한다. |
| dunce 1.0.5 | CC0-1.0. 공식 저장소 `LICENSE`의 전문을 적용한다. |
| ident_case 1.0.1 | MIT. 공식 저장소 `LICENSE`의 전문을 적용한다. |
| selectors 0.41.0 | MPL-2.0. 버전별 소스 머리글이 가리키는 Mozilla MPL-2.0 전문을 적용한다. |
| serial2 0.2.41 | BSD-2-Clause. 공식 저장소의 BSD-2-Clause 전문을 적용한다. |
| objc2-osa-kit 0.3.2 | Apache-2.0. 고정된 공식 저장소의 SDK 고지와 Apache 전문을 함께 표시한다. |
| rustls-pki-types 1.16.0 | Apache-2.0. 배포본에 제공된 두 라이선스 중 Apache 전문을 사용한다. |

- macOS arm64·Intel용 런타임 고지에서 GPL, LGPL, AGPL은 발견되지 않았다. MPL-2.0 패키지는 `cssparser 0.38.0`, `cssparser-macros 0.7.1`, `dtoa-short 0.3.5`, `option-ext 0.2.0`, `selectors 0.41.0`이다. MPL은 Mossband 전체의 MIT 배포와 공존할 수 있으며, 실행 파일 배포에는 해당 MPL 소스의 제공 방법을 함께 안내해야 한다. 이 저장소는 해당 패키지 소스를 수정하지 않는다. [Mozilla MPL 안내](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)
- 다운로드와 함께 안내할 MPL 원본은 [cssparser](https://crates.io/crates/cssparser/0.38.0), [cssparser-macros](https://crates.io/crates/cssparser-macros/0.7.1), [dtoa-short](https://crates.io/crates/dtoa-short/0.3.5), [option-ext](https://crates.io/crates/option-ext/0.2.0), [selectors](https://crates.io/crates/selectors/0.41.0)에서 받을 수 있다.
- objc2의 Xcode SDK 유래 코드와 재배포 조건에 관한 설명은 [원저장소 고지 전문](../scripts/notice-sources/objc2-LICENSE.md) 그대로 앱에 표시한다. 이 원문은 SDK 조건의 별도 검토에 사용한다.
- 제3자가 고지에 직접 명시한 연락처를 [원문 사본](../scripts/notice-sources/email-notices.json)에 보존한다. 고지를 갱신할 때 생성기가 해당 전문을 추출한다. 배포 검사는 인덱스와 전문의 SHA-256이 맞는 주소만 정확히 일치할 때 허용하며, 다른 이메일과 사용자 폴더 경로를 거부한다.
