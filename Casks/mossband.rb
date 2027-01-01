cask "mossband" do
  arch arm: "arm64", intel: "x86_64"

  version "0.4.0"
  sha256 arm:   "23abc0d321727dad82e006f2486b3606e956a3d76eccb853f896d09e1b6025bc",
         intel: "563815f47981f671f5010e697e5d3185ff2d85ae97b8656b5c9e74faf12cfc43"

  url "https://github.com/petercorders/MossBand/releases/download/v#{version}/Mossband-#{version}-macos-#{arch}.zip"
  name "Mossband"
  desc "Forest workspace for Codex and Claude Code sessions"
  homepage "https://mossband.petercoders.com/"

  auto_updates true
  depends_on macos: :sonoma

  app "Mossband.app"

  zap trash: [
    "~/Library/Application Support/io.github.petercorders.mossband",
    "~/Library/WebKit/io.github.petercorders.mossband",
  ]
end
