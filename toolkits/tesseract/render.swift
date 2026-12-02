// SPDX-License-Identifier: GPL-3.0-or-later
// Draws a line of black text on white as a PNG, for check.sh, with Core
// Graphics and Core Text (no window server needed).
//   render "<text>" <out.png>
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let font = CTFontCreateWithName("Helvetica" as CFString, 48, nil)
let line = CTLineCreateWithAttributedString(
  NSAttributedString(
    string: args[1],
    attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1),
    ]))
let bounds = CTLineGetImageBounds(line, nil)
let width = Int(bounds.width) + 80
let height = 140
guard
  let context = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
else { fatalError("No drawing context") }
context.setFillColor(gray: 1, alpha: 1)
context.fill(CGRect(x: 0, y: 0, width: width, height: height))
context.textPosition = CGPoint(x: 40, y: 50)
CTLineDraw(line, context)
guard let image = context.makeImage(),
  let out = CGImageDestinationCreateWithURL(
    URL(fileURLWithPath: args[2]) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fatalError("Can't write \(args[2])") }
CGImageDestinationAddImage(out, image, nil)
guard CGImageDestinationFinalize(out) else { fatalError("Can't write \(args[2])") }
