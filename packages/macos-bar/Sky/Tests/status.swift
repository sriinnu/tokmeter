import AppKit
let bundleID = "dev.sriinnu.tokmeter.sky-preview"
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
guard let app = apps.first, apps.count == 1, app.isFinishedLaunching, !app.isTerminated else {
    print("Preview instances",apps.count)
    exit(1)
}
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
let owned = windows.filter{ ($0[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier }
print("Preview", app.processIdentifier, app.localizedName ?? "", app.isActive, "windows",owned.count)
var main = false
for win in owned {
    if let frame = win[kCGWindowBounds as String] as? [String: CGFloat],let width = frame["Width"],let height = frame["Height"] {
        print("size",width,height)
        if width >= 965 && height >= 625 {main = true}
    }
}
exit(main ? 0 : 2)
