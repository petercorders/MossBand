# Open-source release review

Mossband and the [app icon source](../src-tauri/icons/mossband.svg) are distributed under the [MIT License](../LICENSE). The PNG is used in the Tauri startup image and both READMEs. The ICNS is used for the Finder and Dock icon in the macOS app bundle. Both files were generated from the new icon source.

The initial notice index identified 19 locked Cargo packages for which licence texts were incomplete. After applying the choices below, the current macOS runtime audit has the full text of every selected licence. For an `OR` expression, the audit selects an option with a complete text. For `AND`, all terms apply. The pinned [source index](../scripts/notice-sources/index.json) records the package commits, original addresses and SHA-256 checksums. The app’s **About → Open-source notices** and the [notice index](../scripts/notices-index.json) show each original expression and the selected licence.

| Cargo packages | Selected licence and basis |
| --- | --- |
| block2 0.6.2, objc2 0.6.5, objc2-encode 4.1.0, objc2-foundation 0.3.2 | MIT. The upstream repository specifies MIT at the pinned version. The app displays the standard SPDX text with its original copyright placeholder and the upstream notice. |
| brotli-decompressor 6.4.2 | BSD-3-Clause. The full text comes from the upstream repository’s LICENSE. |
| dispatch2 0.3.1, objc2-app-kit 0.3.2, objc2-core-foundation 0.3.2, objc2-core-graphics 0.3.2, objc2-exception-helper 0.1.1, objc2-io-surface 0.3.2, objc2-quartz-core 0.3.2, objc2-uniform-type-identifiers 0.3.2, objc2-user-notifications 0.3.2, objc2-web-kit 0.3.2 | Apache-2.0. The full text is the one specified by the upstream repository. |
| dunce 1.0.5 | CC0-1.0. The full text comes from the upstream repository’s LICENSE. |
| ident_case 1.0.1 | MIT. The full text comes from the upstream repository’s LICENSE. |
| selectors 0.41.0 | MPL-2.0. The source header for the pinned version points to Mozilla’s MPL-2.0 text. |
| serial2 0.2.41 | BSD-2-Clause. The full text comes from the upstream repository’s LICENSE. |

- The macOS arm64 and Intel runtime audit found no GPL, LGPL or AGPL licences. Five packages use MPL-2.0. The MIT licence for Mossband and MPL-2.0 for those packages can coexist. The app distribution must explain how to obtain the MPL source. Mossband does not modify those packages. See the [Mozilla MPL FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/).
- The pinned MPL sources are [cssparser 0.38.0](https://crates.io/crates/cssparser/0.38.0), [cssparser-macros 0.7.1](https://crates.io/crates/cssparser-macros/0.7.1), [dtoa-short 0.3.5](https://crates.io/crates/dtoa-short/0.3.5), [option-ext 0.2.0](https://crates.io/crates/option-ext/0.2.0) and [selectors 0.41.0](https://crates.io/crates/selectors/0.41.0).
- The app displays the [original objc2 notice](../scripts/notice-sources/objc2-LICENSE.md) for code derived from the Xcode SDK and its redistribution terms. The original notice is the basis for the separate review of the SDK terms.
- The [source notice records](../scripts/notice-sources/email-notices.json) preserve contacts stated by upstream authors. The notice generator checks the text against the pinned hashes. The distribution audit accepts contacts only when they match the notice index and full text, and rejects unrelated contact addresses and user-folder paths.
