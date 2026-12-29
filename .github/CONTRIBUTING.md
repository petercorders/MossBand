# Contributing to Mossband

한국어 안내 · 먼저 이슈를 찾거나 열고 한 PR에 변경 한 가지를 담아 주세요. 외부 기여자는 PR 본문에 `Fixes #123`을 한 줄로 적고 123을 이 저장소의 이슈 번호로 바꿔 주세요. [개발과 시험](../docs/development.md) 방법을 참고하고 AI 사용과 직접 확인한 내용을 밝혀 주세요.

## Start with an issue

Find or open a [bug report or feature proposal](https://github.com/petercorders/MossBand/issues). Describe one change. For a security concern, use [private reporting](SECURITY.md).

Fork the repository on GitHub. Clone your fork and create a branch. Replace `YOUR-USERNAME` with your GitHub username.

```sh
git clone https://github.com/YOUR-USERNAME/MossBand.git
cd MossBand
git switch -c my-change
```

## Build and check your change

Use macOS 14 or later, Xcode Command Line Tools, Node.js 24 with npm, and stable Rust with Cargo and rustfmt. Run these commands from the repository root. The first build may download Rust packages for the notices.

```sh
npm ci
npm run typecheck
npm run build
node --test tests/*.test.mjs
node tests/e2e/run.mjs --check-shards
cargo fmt --check --manifest-path src-tauri/Cargo.toml
(
  export CODEX_HOME="$(mktemp -d)" GIT_CONFIG_GLOBAL=/dev/null
  cargo test --locked --manifest-path src-tauri/Cargo.toml -- --show-output
)
```

The checks above need no model account. The shard command lists scenario counts without opening a browser. For a UI change, run the relevant [screen scenarios](../docs/development.md#screen-tests) with the fake backend. The [development guide](../docs/development.md) also explains how to build the Mac app and run remote Git tests.

## Open the pull request

1. Review the diff. Include relevant tests and update both languages when changing the UI. Submit only work you created or have permission to contribute under the [MIT license](../LICENSE). Keep assets from other games out of Mossband.
2. Commit your change and push the branch to your fork with `git push -u origin my-change`. Open a pull request against `petercorders/MossBand` on GitHub.
3. Outside contributors must put `Fixes #123` on its own line in the PR description. Replace 123 with an issue number in **this repository**. Use plain text. The [workflow](workflows/pr.yml) ignores comments and fenced examples. A pull request number does not count.
4. Fill in the template. List what you ran, the results and anything you skipped. Include before and after screenshots for visible changes. Remove private data. Say where you used AI and what you checked yourself.
5. Check **PR checks passed** on GitHub. Frontend and Chromium checks run on Ubuntu. Rust runs on macOS. If **Linked issue** fails, check the number and edit the PR description. Editing the description runs the checks again.

Maintainers may adapt or reimplement a proposal and will credit the original contributors. Maintainers handle version bumps, tags and releases.
