// Prints "<windowID> <ownerPID> <width>x<height>" for every normal on-screen window.
import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  print(w[kCGWindowNumber as String] ?? 0, w[kCGWindowOwnerPID as String] ?? 0, "\(b["Width"] ?? 0)x\(b["Height"] ?? 0)")
}
