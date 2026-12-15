// SPDX-License-Identifier: GPL-3.0-or-later
// Prints how many pages each PDF has, as macOS's PDFKit opens it, or 0
// when it can't. Only for checking the toolkit, never shipped.
//
//   pdfpages <file.pdf>...
import Foundation
import PDFKit

for path in CommandLine.arguments.dropFirst() {
  let pages = PDFDocument(url: URL(fileURLWithPath: path))?.pageCount ?? 0
  print("\(pages)\t\(path)")
}
