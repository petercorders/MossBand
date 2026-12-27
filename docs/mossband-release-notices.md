# 출시용 오픈소스 고지 검토

Mossband와 [새 앱 아이콘 원본](../src-tauri/icons/mossband.svg)은 [MIT](../LICENSE)로 배포한다. PNG는 Tauri의 시작 이미지와 한영 README에 쓰이고, ICNS는 macOS 번들의 Finder와 Dock 아이콘에 쓰인다. 두 파일은 새 원본을 래스터로 변환해 만든 것이다.

기준 잠금 파일의 고지에는 전문이 하나라도 없는 Cargo 패키지가 19개였다. 다음 표는 버전별 확인 결과다. Cargo 패키지의 VCS 커밋과 원문 주소·SHA-256은 [출처 목록](../scripts/notice-sources/index.json)에 고정했다. 앱의 **정보 → 오픈소스 고지**에도 주소와 발견한 문서를 표시한다. 전체 패키지와 전문 미확인 항목은 [고지 인덱스](../scripts/notices-index.json)에 있다.

| Cargo 패키지 | 해당 버전에서 확인한 원문과 미확인 |
|---|---|
| block2 0.6.2 | objc2 저장소가 MIT를 지정한다. 해당 버전 저장소에서 MIT 전문은 찾지 못했다. |
| brotli-decompressor 6.4.2 | 공식 저장소 `LICENSE`의 BSD-3-Clause 전문을 확인했다. 선택지인 MIT 전문은 찾지 못했다. |
| dispatch2 0.3.1 | objc2 저장소 고지가 가리키는 Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 해당 버전 저장소에서 찾지 못했다. |
| dunce 1.0.5 | 공식 저장소 `LICENSE`에 CC0-1.0 전문이 있다. MIT-0·Apache-2.0 전문은 해당 버전 저장소에서 찾지 못했다. |
| ident_case 1.0.1 | 공식 저장소 `LICENSE`에 MIT 전문이 있다. Apache-2.0 전문은 해당 버전 저장소에서 찾지 못했다. |
| objc2-app-kit 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-core-foundation 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-core-graphics 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-encode 4.1.0 | objc2 저장소가 MIT를 지정한다. 전문은 찾지 못했다. |
| objc2-exception-helper 0.1.1 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-foundation 0.3.2 | objc2 저장소가 MIT를 지정한다. 전문은 찾지 못했다. |
| objc2-io-surface 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-quartz-core 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-uniform-type-identifiers 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-user-notifications 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2-web-kit 0.3.2 | Apache-2.0 전문을 넣었다. Zlib·MIT 전문은 찾지 못했다. |
| objc2 0.6.5 | 공식 저장소가 MIT를 지정한다. 전문은 찾지 못했다. |
| selectors 0.41.0 | Stylo의 버전별 소스 머리글이 가리키는 Mozilla MPL-2.0 전문을 넣었다. |
| serial2 0.2.41 | 공식 저장소에 BSD-2-Clause 전문과 Apache-2.0 짧은 고지가 있다. 짧은 고지가 가리키는 Apache-2.0 전문을 함께 넣었다. |

- macOS arm64·Intel용 런타임 고지에서 GPL, LGPL, AGPL은 발견되지 않았다. MPL-2.0 패키지는 `cssparser 0.38.0`, `cssparser-macros 0.7.1`, `dtoa-short 0.3.5`, `option-ext 0.2.0`, `selectors 0.41.0`이다. MPL은 Mossband 전체의 MIT 배포와 공존할 수 있으며, 실행 파일 배포에는 해당 MPL 소스의 제공 방법을 함께 안내해야 한다. 이 저장소는 해당 패키지 소스를 수정하지 않는다. [Mozilla MPL 안내](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)
- 다운로드와 함께 안내할 MPL 원본은 [cssparser](https://crates.io/crates/cssparser/0.38.0), [cssparser-macros](https://crates.io/crates/cssparser-macros/0.7.1), [dtoa-short](https://crates.io/crates/dtoa-short/0.3.5), [option-ext](https://crates.io/crates/option-ext/0.2.0), [selectors](https://crates.io/crates/selectors/0.41.0)에서 받을 수 있다.
- 출시 전 네 MIT 전용 objc2 계열 패키지의 전문을 확인한다. objc2 고지는 Xcode SDK에서 유래한 코드의 재배포 조건도 별도로 언급한다. 해당 조건과 고지 원문 속 공개 연락처를 배포 파일의 이메일 검사 조건과 함께 확인한다. [objc2 원문 고지](https://github.com/madsmtm/objc2/blob/d7d2fa23ceaa5e6096c923b081040e5d81b3b9df/LICENSE.md)
