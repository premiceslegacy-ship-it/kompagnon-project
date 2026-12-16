import CoreGraphics
import Darwin
import Foundation
import PDFKit
import Vision

private enum ScanFailure: Error {
    case invalidInput
    case unreadable
    case limitExceeded
    case cpuLimitRead
    case cpuLimitSet
    case processing

    var exitCode: Int32 {
        switch self {
        case .invalidInput, .cpuLimitRead, .cpuLimitSet, .processing: return 1
        case .unreadable: return 2
        case .limitExceeded: return 3
        }
    }

    var message: String {
        switch self {
        case .invalidInput: return "scan: usage: scan <PDF>"
        case .unreadable: return "scan: PDF empty or unreadable"
        case .limitExceeded: return "scan: PDF exceeds processing limits"
        case .cpuLimitRead: return "scan: unable to read CPU limit"
        case .cpuLimitSet: return "scan: unable to set CPU limit"
        case .processing: return "scan: unable to process PDF"
        }
    }
}

private let maxPDFBytes: Int64 = 10 * 1024 * 1024
private let maxPages = 60
private let maxCharacters = 85_000
private let maxTextBytes = maxCharacters * 4
private let maxRasterDimension = 3_000
private let bytesPerPixel = 4
private let maxRasterBytes = 16 * 1024 * 1024
private let maxRasterPixels = maxRasterBytes / bytesPerPixel
private let maxTotalRasterPixels: Int64 = 80_000_000
private let maxPageSidePoints: CGFloat = 1_000_000
private let nativeTextThreshold = 24
private let minimumOCRConfidence: Float = 0.35
private let softCPULimit: rlim_t = 25
private let hardCPULimit: rlim_t = 30

private func terminateAtCPULimit(_: Int32) {
    _exit(3)
}

private func installResourceLimits() throws {
    // signal() returns the prior disposition; nil is the normal SIG_DFL state.
    _ = signal(SIGXCPU, terminateAtCPULimit)
    var currentCPULimit = rlimit()
    guard getrlimit(RLIMIT_CPU, &currentCPULimit) == 0 else {
        throw ScanFailure.cpuLimitRead
    }
    let cpuCap = min(hardCPULimit, currentCPULimit.rlim_max)
    var boundedCPULimit = rlimit(
        rlim_cur: min(softCPULimit, cpuCap),
        rlim_max: cpuCap
    )
    guard setrlimit(RLIMIT_CPU, &boundedCPULimit) == 0 else {
        throw ScanFailure.cpuLimitSet
    }
}


private func isSubstantial(_ text: String) -> Bool {
    let alphanumerics = CharacterSet.alphanumerics
    var count = 0
    for scalar in text.unicodeScalars where alphanumerics.contains(scalar) {
        count += 1
        if count >= nativeTextThreshold { return true }
    }
    return false
}

private struct OCRLine {
    let text: String
    let minX: CGFloat
    let midY: CGFloat
    let height: CGFloat
}

private func rasterize(_ page: PDFPage) throws -> CGImage {
    guard let pdfPage = page.pageRef else { throw ScanFailure.unreadable }
    let bounds = page.bounds(for: .mediaBox)
    guard bounds.width.isFinite, bounds.height.isFinite,
          bounds.width > 0, bounds.height > 0 else {
        throw ScanFailure.unreadable
    }
    guard bounds.width <= maxPageSidePoints, bounds.height <= maxPageSidePoints else {
        throw ScanFailure.limitExceeded
    }

    let largestSide = max(bounds.width, bounds.height)
    let area = bounds.width * bounds.height
    guard area.isFinite, area > 0 else { throw ScanFailure.limitExceeded }
    let scale = min(
        180.0 / 72.0,
        CGFloat(maxRasterDimension) / largestSide,
        sqrt(CGFloat(maxRasterPixels) / area)
    )
    let pixelWidth = Int((bounds.width * scale).rounded(.up))
    let pixelHeight = Int((bounds.height * scale).rounded(.up))
    guard pixelWidth > 0, pixelHeight > 0,
          pixelWidth <= maxRasterDimension, pixelHeight <= maxRasterDimension,
          pixelWidth <= maxRasterPixels / pixelHeight else {
        throw ScanFailure.limitExceeded
    }

    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(
            data: nil,
            width: pixelWidth,
            height: pixelHeight,
            bitsPerComponent: 8,
            bytesPerRow: pixelWidth * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
          ) else {
        throw ScanFailure.processing
    }

    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight))
    let drawRect = CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight)
    context.concatenate(pdfPage.getDrawingTransform(.mediaBox, rect: drawRect, rotate: 0, preserveAspectRatio: true))
    context.drawPDFPage(pdfPage)
    guard let image = context.makeImage() else { throw ScanFailure.processing }
    return image
}

private func recognize(_ image: CGImage) throws -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["fr-FR"]
    request.usesLanguageCorrection = true
    request.minimumTextHeight = 0.003

    do {
        try VNImageRequestHandler(cgImage: image).perform([request])
    } catch {
        throw ScanFailure.unreadable
    }

    guard let observations = request.results else { throw ScanFailure.unreadable }
    if observations.isEmpty { return "" }

    var lines: [OCRLine] = []
    lines.reserveCapacity(observations.count)
    for observation in observations {
        guard let candidate = observation.topCandidates(1).first,
              candidate.confidence >= minimumOCRConfidence else {
            throw ScanFailure.unreadable
        }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ScanFailure.unreadable }
        let box = observation.boundingBox
        lines.append(OCRLine(text: text, minX: box.minX, midY: box.midY, height: box.height))
    }

    lines.sort { $0.midY > $1.midY }
    var rows: [[OCRLine]] = []
    var rowCenters: [CGFloat] = []
    for line in lines {
        if let center = rowCenters.last,
           abs(line.midY - center) <= max(0.012, line.height * 0.55) {
            rows[rows.count - 1].append(line)
            rowCenters[rowCenters.count - 1] = (center + line.midY) / 2
        } else {
            rows.append([line])
            rowCenters.append(line.midY)
        }
    }

    let text = rows.map { row in
        row.sorted { $0.minX < $1.minX }.map(\.text).joined(separator: " ")
    }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { throw ScanFailure.unreadable }
    return text
}

private func pageText(_ page: PDFPage, totalRasterPixels: inout Int64) throws -> String {
    if let native = page.string {
        guard native.utf8.count <= maxTextBytes else { throw ScanFailure.limitExceeded }
        let trimmed = native.trimmingCharacters(in: .whitespacesAndNewlines)
        if isSubstantial(trimmed) { return trimmed }
    }

    let image = try rasterize(page)
    let pagePixels = Int64(image.width) * Int64(image.height)
    guard totalRasterPixels <= maxTotalRasterPixels - pagePixels else {
        throw ScanFailure.limitExceeded
    }
    totalRasterPixels += pagePixels
    return try recognize(image)
}

private func scanPDF(_ url: URL) throws -> [String] {
    let attributes: [FileAttributeKey: Any]
    do {
        attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    } catch {
        throw ScanFailure.invalidInput
    }
    guard attributes[.type] as? FileAttributeType == .typeRegular,
          let size = (attributes[.size] as? NSNumber)?.int64Value else {
        throw ScanFailure.invalidInput
    }
    guard size > 0 else { throw ScanFailure.unreadable }
    guard size <= maxPDFBytes else { throw ScanFailure.limitExceeded }

    let input: Data
    do {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var contents = Data()
        contents.reserveCapacity(Int(size))
        let readLimit = Int(maxPDFBytes) + 1
        while contents.count < readLimit {
            let remaining = readLimit - contents.count
            guard let chunk = try file.read(upToCount: min(64 * 1024, remaining)),
                  !chunk.isEmpty else { break }
            contents.append(chunk)
        }
        input = contents
    } catch {
        throw ScanFailure.invalidInput
    }
    guard !input.isEmpty else { throw ScanFailure.unreadable }
    guard input.count <= Int(maxPDFBytes) else { throw ScanFailure.limitExceeded }

    guard let document = PDFDocument(data: input), !document.isLocked else {
        throw ScanFailure.unreadable
    }
    let pageCount = document.pageCount
    guard pageCount > 0 else { throw ScanFailure.unreadable }
    guard pageCount <= maxPages else { throw ScanFailure.limitExceeded }

    var pages: [String] = []
    pages.reserveCapacity(pageCount)
    var totalCharacters = 0
    var totalRasterPixels: Int64 = 0

    for index in 0..<pageCount {
        guard let page = document.page(at: index) else { throw ScanFailure.unreadable }
        let text = try autoreleasepool { try pageText(page, totalRasterPixels: &totalRasterPixels) }
        guard text.utf8.count <= maxTextBytes else { throw ScanFailure.limitExceeded }
        let characterCount = text.count
        guard characterCount <= maxCharacters - totalCharacters else {
            throw ScanFailure.limitExceeded
        }
        totalCharacters += characterCount
        pages.append(text)
    }

    guard pages.count == pageCount, totalCharacters > 0 else { throw ScanFailure.unreadable }
    return pages
}

private func writeError(_ failure: ScanFailure) {
    let data = Data((failure.message + "\n").utf8)
    try? FileHandle.standardError.write(contentsOf: data)
}

private func run() -> Int32 {
    guard CommandLine.arguments.count == 2 else {
        writeError(.invalidInput)
        return ScanFailure.invalidInput.exitCode
    }

    do {
        try installResourceLimits()
        let url = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: false)
        let pages = try scanPDF(url)
        var json = try JSONEncoder().encode(pages)
        json.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: json)
        return 0
    } catch let failure as ScanFailure {
        writeError(failure)
        return failure.exitCode
    } catch {
        writeError(.processing)
        return ScanFailure.processing.exitCode
    }
}

exit(run())
