cask "mossband" do
  arch arm: "arm64", intel: "x86_64"

  version "0.3.0"
  sha256 arm:   "3a9caac89667b4f7cc0b3a0ed28a676e76c6706a9dfdcc4fc94369a51b858c37",
         intel: "cdc9643a5f711e9a43e23ec84d1f89e05b580affc5bd6b4dba7e11547d062925"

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
