cask "mossband" do
  arch arm: "arm64", intel: "x86_64"

  version "0.2.0"
  sha256 arm:   "ba2bb8fe5652ad0cb3ba19364ad12d9592b74f3e13bd6a4a9acc2aae00d862ac",
         intel: "041696563a3fdc1cae40994d96b53cb7474b7c824dadb9d6c7aa794f74bf230d"

  url "https://github.com/petercorders/MossBand/releases/download/v#{version}/Mossband-#{version}-macos-#{arch}.zip",
      verified: "github.com/petercorders/MossBand/"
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
