# Contributing to Mossband

한국어 안내 · 먼저 이슈를 찾거나 열고 한 PR에 변경 한 가지를 담아 주세요. 관련 이슈가 있다면 PR 본문에 연결해 주세요. [개발과 시험](../docs/development.md) 방법을 참고하고 AI 사용과 직접 확인한 내용을 밝혀 주세요. PR은 소유자가 승인해야 병합합니다. 각 PR에서 짧은 검사 하나를 실행하고, 전체 검사는 하루 한 번 릴리스 전에 실행합니다.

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
node --test tests/*.test.mjs
node tests/e2e/run.mjs --check-shards
npm run build
```

The checks above need no model account. The shard command lists scenario counts without opening a browser. For a UI change, run the relevant [screen scenarios](../docs/development.md#screen-tests) with the fake backend. The [development guide](../docs/development.md) also explains how to build the Mac app and run Rust and remote Git tests.

## Open the pull request

1. Review the diff. Include relevant tests and update both languages when changing the UI. Submit only work you created or have permission to contribute under the [MIT license](../LICENSE). Keep assets from other games out of Mossband.
2. Commit your change and push the branch to your fork with `git push -u origin my-change`. Open a pull request against `petercorders/MossBand` on GitHub.
3. If there is a related issue, please link it in the PR description. Use `Fixes #123` with the issue number if the PR resolves the issue.
4. Fill in the template. List what you ran, the results and anything you skipped. Include before and after screenshots for visible changes. Remove private data. Say where you used AI and what you checked yourself.
5. Check **PR checks passed** on GitHub. One short check runs on every PR to catch a broken build. The owner decides whether to approve the PR. Maintainers review the full checks once a day before releasing.

Maintainers may adapt or reimplement a proposal and will credit the original contributors. Maintainers handle version bumps, tags and releases.
