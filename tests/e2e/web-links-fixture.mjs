// Capture browser opens through the normal IPC entry point.
export async function recordWebLinks(page) {
  await page.evaluate(() => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    fake.webLinks = [];
    ipc.invoke = async (command, args) => {
      if (command !== "editor_web_link") return invoke(command, args);
      fake.webLinks.push(args.url);
      await fake.held[command];
      if (fake.webLinkFailure) throw { code: "system" };
    };
  });
}
