> 한국어 요약 · 먼저 이슈를 열고 PR 하나에 변경 한 가지를 담아 주세요. 외부 기여자는 PR 설명에 `Fixes #번호`를 적어 주세요. 직접 만들었거나 MIT로 제공할 권한이 있는 작업만 제출하고 AI 사용을 밝혀 주세요.

# Contributing to Mossband

Open or find an issue before starting work. Outside contributors must put `Fixes #123` in the PR description, using the number of an issue in this repository. Keep each PR focused on one change.

On macOS, install Node.js, Rust and Xcode Command Line Tools. Install Git and the Codex CLI to try a live session.

```sh
npm ci
npm run tauri dev
npm run typecheck
npm run build
node --test tests/*.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

Use an isolated Codex home and a throwaway Git repository for tests. See the [development guide](../docs/development.md) for screen tests with Chromium and a fake backend.

Mossband’s forest and characters use original designs. Submit work you created or have permission to contribute under MIT, and keep assets from other games out of the project. Say where you used AI and what you checked yourself.

Maintainers may adapt or reimplement a proposal and will credit the original contributors. Maintainers handle version bumps, tags and releases.
