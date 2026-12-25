// Another app for scripts/qa/forest_native.py to put in front of Mossband.
//   small: beside it   cover: over all of it   space: on a full-screen Space of its own   quit
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let screen = NSScreen.main!.frame
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
                      styleMask: [.titled, .resizable], backing: .buffered, defer: false)
window.backgroundColor = .darkGray
window.isOpaque = true
window.collectionBehavior = [.fullScreenPrimary]
let cover = NSWindow(contentRect: screen, styleMask: [.borderless], backing: .buffered, defer: false)
cover.backgroundColor = .darkGray
cover.isOpaque = true

func say(_ text: String) {
    print("\(text) \(Int(Date().timeIntervalSince1970 * 1000))")
    fflush(stdout)
}
Thread.detachNewThread {
    while let line = readLine() {
        DispatchQueue.main.async {
            let full = window.styleMask.contains(.fullScreen)
            switch line {
            case "small":
                cover.orderOut(nil)
                window.setFrameOrigin(NSPoint(x: screen.maxX - 200, y: 0))
                window.makeKeyAndOrderFront(nil)
            case "cover":
                window.orderOut(nil)
                cover.makeKeyAndOrderFront(nil)
            case "space":
                cover.orderOut(nil)
                window.makeKeyAndOrderFront(nil)
                if !full { window.toggleFullScreen(nil) }
            default:
                exit(0)
            }
            app.activate(ignoringOtherApps: true)
            say(line)
        }
    }
    DispatchQueue.main.async { exit(0) }
}
app.run()
