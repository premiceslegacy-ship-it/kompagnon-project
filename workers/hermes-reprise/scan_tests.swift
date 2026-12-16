import CoreGraphics
import CoreText
import Foundation

private enum FixturePage {
    case native(String)
    case scanned(String)
    case blankScan
}

private let mediaBox = CGRect(x: 0, y: 0, width: 612, height: 792)

private func drawText(_ text: String, on context: CGContext, x: CGFloat, y: CGFloat, size: CGFloat) {
    let font = CTFontCreateWithName("Helvetica" as CFString, size, nil)
    let attributes: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0.04, alpha: 1)
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
    context.textMatrix = .identity
    context.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, context)
}

private func scannedImage(text: String?) throws -> CGImage {
    let width = 1800
    let height = 2300
    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { throw TestFailure.fixture }

    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    if let text {
        let lines = text.components(separatedBy: "\n")
        for (index, line) in lines.enumerated() {
            drawText(line, on: context, x: 150, y: CGFloat(height - 260 - index * 190), size: 78)
        }
    }
    guard let image = context.makeImage() else { throw TestFailure.fixture }
    return image
}

private func writePDF(_ pages: [FixturePage], to url: URL) throws {
    let data = NSMutableData()
    var box = mediaBox
    guard let consumer = CGDataConsumer(data: data as CFMutableData),
          let context = CGContext(consumer: consumer, mediaBox: &box, nil) else {
        throw TestFailure.fixture
    }

    for page in pages {
        context.beginPDFPage(nil)
        switch page {
        case .native(let text):
            let largeText = text.count > 10_000
            let fontSize: CGFloat = largeText ? 1 : 22
            for (index, line) in text.components(separatedBy: "\n").enumerated() {
                let baseline = largeText ? 700 - CGFloat(index % 80) * 8 : 700 - CGFloat(index) * 46
                drawText(line, on: context, x: 54, y: baseline, size: fontSize)
            }
        case .scanned(let text):
            context.draw(try scannedImage(text: text), in: mediaBox)
        case .blankScan:
            context.draw(try scannedImage(text: nil), in: mediaBox)
        }
        context.endPDFPage()
    }
    context.closePDF()
    try (data as Data).write(to: url, options: .atomic)
}

private enum TestFailure: Error {
    case fixture
    case assertion(String)
    case process(String)
}

private struct Result {
    let status: Int32
    let stdout: Data
    let stderr: Data
}

private func runScanner(_ executable: URL, pdf: URL) throws -> Result {
    let process = Process()
    process.executableURL = executable
    process.arguments = [pdf.path]
    let output = Pipe()
    let errors = Pipe()
    process.standardOutput = output
    process.standardError = errors
    do {
        try process.run()
    } catch {
        throw TestFailure.process("could not start scanner")
    }
    let stdout = output.fileHandleForReading.readDataToEndOfFile()
    let stderr = errors.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return Result(status: process.terminationStatus, stdout: stdout, stderr: stderr)
}

private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    guard condition() else { throw TestFailure.assertion(message) }
}

private func expectJSON(_ result: Result, pages expectedCount: Int, contains expectedText: String) throws {
    let diagnostic = String(decoding: result.stderr, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    try require(result.status == 0, "expected successful scan (exit \(result.status)): \(diagnostic)")
    let pages: [String]
    do {
        pages = try JSONDecoder().decode([String].self, from: result.stdout)
    } catch {
        throw TestFailure.assertion("stdout was not a JSON list of strings")
    }
    try require(pages.count == expectedCount, "one output string is required per PDF page")
    try require(pages.contains(where: { $0.localizedCaseInsensitiveContains(expectedText) }), "expected text was not extracted")
}

private func runTests(scanner: URL) throws {
    let temporaryDirectory = FileManager.default.temporaryDirectory
        .appendingPathComponent("hermes-scan-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: temporaryDirectory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: temporaryDirectory) }

    let nativePDF = temporaryDirectory.appendingPathComponent("native.pdf")
    try writePDF([.native("Facture numéro 1048\nMontant total : 1 240 euros")], to: nativePDF)
    try expectJSON(try runScanner(scanner, pdf: nativePDF), pages: 1, contains: "1 240 euros")

    let scannedPDF = temporaryDirectory.appendingPathComponent("scanned.pdf")
    try writePDF([.scanned("FACTURE N° 1048\nMontant total : 1 240 euros\nÉchéance : 30 novembre 2025")], to: scannedPDF)
    try expectJSON(try runScanner(scanner, pdf: scannedPDF), pages: 1, contains: "1 240 euros")

    let mixedPDF = temporaryDirectory.appendingPathComponent("mixed.pdf")
    try writePDF([
        .native("Facture numéro 1048\nMontant total : 1 240 euros"),
        .blankScan,
        .scanned("Échéance : 30 novembre 2025\nRéférence : DOSSIER 2025")
    ], to: mixedPDF)
    let mixedResult = try runScanner(scanner, pdf: mixedPDF)
    try expectJSON(mixedResult, pages: 3, contains: "1 240 euros")
    let mixedPages = try JSONDecoder().decode([String].self, from: mixedResult.stdout)
    try require(mixedPages[1].isEmpty, "blank page changed numbering")
    try require(mixedPages[2].localizedCaseInsensitiveContains("30 novembre 2025"), "scanned page was not OCRed")

    let blankPDF = temporaryDirectory.appendingPathComponent("blank.pdf")
    try writePDF([.blankScan], to: blankPDF)
    let blankResult = try runScanner(scanner, pdf: blankPDF)
    try require(blankResult.status == 2, "blank scan must fail closed with exit 2")
    try require(blankResult.stdout.isEmpty, "failed scans must not emit partial JSON")

    let tooManyPagesPDF = temporaryDirectory.appendingPathComponent("too-many-pages.pdf")
    try writePDF(Array(repeating: .native("Synthetic page"), count: 61), to: tooManyPagesPDF)
    let pageLimitResult = try runScanner(scanner, pdf: tooManyPagesPDF)
    try require(pageLimitResult.status == 3, "more than 60 pages must exit 3")
    try require(pageLimitResult.stdout.isEmpty, "limit failures must not emit partial JSON")

    let tooLargePDF = temporaryDirectory.appendingPathComponent("too-large.pdf")
    try Data(repeating: 0, count: 10 * 1024 * 1024 + 1).write(to: tooLargePDF)
    let sizeLimitResult = try runScanner(scanner, pdf: tooLargePDF)
    try require(sizeLimitResult.status == 3, "input above 10 MiB must exit 3")
    try require(sizeLimitResult.stdout.isEmpty, "limit failures must not emit partial JSON")

    let tooMuchTextPDF = temporaryDirectory.appendingPathComponent("too-much-text.pdf")
    let tooMuchText = (0..<1_001).map { _ in String(repeating: "A", count: 85) }.joined(separator: "\n")
    try writePDF([.native(tooMuchText)], to: tooMuchTextPDF)
    let textPDFSize = try FileManager.default.attributesOfItem(atPath: tooMuchTextPDF.path)[.size] as? NSNumber
    try require((textPDFSize?.int64Value ?? Int64.max) <= 10 * 1024 * 1024, "text-limit fixture must stay under file-size limit")
    let textLimitResult = try runScanner(scanner, pdf: tooMuchTextPDF)
    let textDiagnostic = String(decoding: textLimitResult.stderr, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    try require(textLimitResult.status == 3, "more than 85,000 characters must exit 3 (got \(textLimitResult.status): \(textDiagnostic))")
    try require(textLimitResult.stdout.isEmpty, "limit failures must not emit partial JSON")
}

let scannerPath = CommandLine.arguments.count == 2 ? CommandLine.arguments[1] : ""
guard !scannerPath.isEmpty else {
    FileHandle.standardError.write(Data("usage: scan_tests <path-to-scan>\n".utf8))
    exit(1)
}

do {
    try runTests(scanner: URL(fileURLWithPath: scannerPath))
    print("PASS: native text, French scan OCR, mixed pages, blank scan exit 2, page/size/text limits exit 3")
    exit(0)
} catch let failure as TestFailure {
    switch failure {
    case .fixture: fputs("FAIL: could not create synthetic PDF fixture\n", stderr)
    case .assertion(let message): fputs("FAIL: \(message)\n", stderr)
    case .process(let message): fputs("FAIL: \(message)\n", stderr)
    }
    exit(1)
} catch {
    fputs("FAIL: synthetic PDF test error\n", stderr)
    exit(1)
}
