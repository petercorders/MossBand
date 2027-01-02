cask "mossband" do
  arch arm: "arm64", intel: "x86_64"

  version "0.5.0"
  sha256 arm:   "3c79be8b93a1911ba4de29ba4c8e39383051f88758d8589d79209178ba8e84a5",
         intel: "7c5d1cd1fa582205061f9cc1fa95541f52566c85bc53e0689f7690d0ed5783ee"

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
